// The span store. writeSpans validates and normalizes spans (derive.ts), stores them, and — for spans
// that were not stored before — updates the trace metrics (apm_stats), the dependency stats
// (apm_deps), the service catalog (apm_services, apm_versions) and error tracking (error_issues,
// error_stats), all in one transaction so a retried batch never double counts.
import { sql, type SQL } from 'drizzle-orm';
import { apmDeps, apmPendingLinks, apmServices, apmStats, apmVersions, errorIssues, errorStats, spans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { SpanInput, WriteResult } from '../types';
import { SYNTHETICS_SERVICE, normalizeSpan, type NormalizedSpan, type PeerType } from './derive';
import { prepareLlmSpans } from '../llm/hook';
import { tapSpans } from '../taps';
import { applyPipelines } from '../pipelines/apply';
import { prepareDataStreams } from '../datastreams/hook';
import { fingerprintError } from './errors';
import { sketchAdd, sketchToJson } from './sketch';
import { recordSpanErrors } from '../errors/apm';

type Tx = Parameters<Parameters<Ctx['db']['transaction']>[0]>[0];
export type Db = Ctx['db'] | Tx;

/** Stats are kept at these resolutions (seconds). */
export const STAT_RESOLUTIONS = [60, 3600] as const;
const INSERT_CHUNK = 500;
const UPSERT_CHUNK = 1000;

const SERVICE_TYPE_RANK: Record<string, number> = { custom: 0, queue: 1, rpc: 2, web: 3 };

export interface StoredSpanRow {
  span: NormalizedSpan;
  isEntry: boolean;
  linkPending: boolean;
  fingerprint: string | null;
  culprit: string | null;
  /** Adjusted count (writeSpans sets it from SpanInput.weight or the batch option). */
  weight?: number;
  /** false: counted in the trace metrics but not stored. */
  keep?: boolean;
}

/** Clamps an adjusted count to a whole number in 1..10000 (undefined when not a finite number). */
export function clampWeight(w: unknown): number | undefined {
  return typeof w === 'number' && Number.isFinite(w) ? Math.min(10_000, Math.max(1, Math.floor(w))) : undefined;
}

/** Microsecond-precise timestamptz literal (JS Dates only keep milliseconds). */
export function isoMicros(us: number): string {
  const ms = Math.floor(us / 1000);
  const micros = Math.round(us - ms * 1000);
  const iso = new Date(ms).toISOString(); // 2024-01-01T00:00:00.000Z
  return `${iso.slice(0, 23)}${String(Math.min(999, micros)).padStart(3, '0')}Z`;
}

const bucket = (ms: number, res: number) => Math.floor(ms / (res * 1000)) * res * 1000;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ------------------------------------------------------------------------------------------ aggregates

interface StatAgg {
  res: number;
  ts: number;
  service: string;
  env: string;
  version: string;
  resource: string;
  hits: number;
  errors: number;
  durSum: number;
  durMin: number;
  durMax: number;
  h2: number;
  h3: number;
  h4: number;
  h5: number;
  hist: Map<number, number>;
}

export interface DepAgg {
  res: number;
  ts: number;
  caller: string;
  env: string;
  callee: string;
  kind: 'peer' | 'call' | 'async' | 'direct';
  peer: string;
  calleeType: PeerType;
  calls: number;
  errors: number;
  durSum: number;
}

export type DepEvent = Omit<DepAgg, 'res' | 'ts' | 'calls' | 'errors' | 'durSum'> & { atMs: number; error: boolean; durationMs: number };

interface IssueAgg {
  fingerprint: string;
  service: string;
  env: string | null;
  type: string;
  message: string;
  culprit: string | null;
  resource: string;
  count: number;
  firstUs: number;
  lastUs: number;
  lastTraceId: string;
  sample: Record<string, unknown>;
}

/** apm_stats rows with this resource aggregate all of a service's entry spans (service-level RED). */
export const SERVICE_ROLLUP = '';

function addStat(map: Map<string, StatAgg>, s: NormalizedSpan, weight: number): void {
  const startMs = s.startUs / 1000;
  const env = s.env ?? '';
  const version = s.version ?? '';
  for (const res of STAT_RESOLUTIONS) {
    for (const resource of [s.resource, SERVICE_ROLLUP]) addStatRow(map, s, weight, res, bucket(startMs, res), env, version, resource);
  }
}

function addStatRow(map: Map<string, StatAgg>, s: NormalizedSpan, w: number, res: number, ts: number, env: string, version: string, resource: string): void {
  const key = `${res}|${ts}|${s.service}|${env}|${resource}|${version}`;
  let a = map.get(key);
  if (!a) {
    a = { res, ts, service: s.service, env, version, resource, hits: 0, errors: 0, durSum: 0, durMin: Infinity, durMax: 0, h2: 0, h3: 0, h4: 0, h5: 0, hist: new Map() };
    map.set(key, a);
  }
  a.hits += w;
  if (s.status === 'error') a.errors += w;
  a.durSum += s.durationMs * w;
  a.durMin = Math.min(a.durMin, s.durationMs);
  a.durMax = Math.max(a.durMax, s.durationMs);
  const st = s.httpStatus;
  if (st !== null) {
    if (st >= 500) a.h5 += w;
    else if (st >= 400) a.h4 += w;
    else if (st >= 300) a.h3 += w;
    else if (st >= 200) a.h2 += w;
  }
  sketchAdd(a.hist, s.durationMs, w);
}

/** Adds one call (standing for `weight` calls) to the dependency stats. */
export function addDep(map: Map<string, DepAgg>, d: DepEvent, weight = 1): void {
  for (const res of STAT_RESOLUTIONS) {
    const ts = bucket(d.atMs, res);
    const key = `${res}|${ts}|${d.caller}|${d.env}|${d.callee}|${d.kind}|${d.peer}`;
    let a = map.get(key);
    if (!a) {
      a = { res, ts, caller: d.caller, env: d.env, callee: d.callee, kind: d.kind, peer: d.peer, calleeType: d.calleeType, calls: 0, errors: 0, durSum: 0 };
      map.set(key, a);
    }
    a.calls += weight;
    if (d.error) a.errors += weight;
    a.durSum += d.durationMs * weight;
  }
}

interface PairSpan {
  service: string;
  kind: string;
  peerService: string | null;
  status: string;
  durationMs: number;
}

/**
 * The dependency implied by a cross-service parent → child pair (the child being an entry span):
 * client → server is a "call" measured by the client span, producer → consumer an "async" edge
 * measured by the consumer, anything else a "direct" edge measured by the child.
 */
export function edgeForPair(parent: PairSpan, child: PairSpan & { env: string | null; startUs: number }): DepEvent | null {
  if (parent.service === child.service) return null;
  const env = child.env ?? '';
  const atMs = child.startUs / 1000;
  if (parent.kind === 'client') {
    return { caller: parent.service, env, callee: child.service, kind: 'call', peer: parent.peerService ?? '', calleeType: 'service', atMs, error: parent.status === 'error', durationMs: parent.durationMs };
  }
  if (parent.kind === 'producer') {
    return { caller: parent.service, env, callee: child.service, kind: 'async', peer: parent.peerService ?? '', calleeType: 'service', atMs, error: child.status === 'error', durationMs: child.durationMs };
  }
  return { caller: parent.service, env, callee: child.service, kind: 'direct', peer: '', calleeType: 'service', atMs, error: child.status === 'error', durationMs: child.durationMs };
}

// ------------------------------------------------------------------------------------------ upserts

const ex = (col: string) => sql.raw(`excluded.${col}`);

/** jsonb {bin: count} sum of the stored and the incoming sketch. */
const mergedHist = sql`(select coalesce(jsonb_object_agg(k, n), '{}'::jsonb) from (select k, sum(v::bigint) as n from (select key as k, value as v from jsonb_each_text(${apmStats.hist}) union all select key, value from jsonb_each_text(excluded.hist)) u group by k) g)`;

const byKeyOrder = <T>(a: [string, T], b: [string, T]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

async function upsertStats(db: Db, map: Map<string, StatAgg>): Promise<void> {
  if (!map.size) return;
  // Sorted so concurrent writers lock rows in the same order.
  const values = [...map.entries()].sort(byKeyOrder).map(([, a]) => ({
    res: a.res,
    ts: new Date(a.ts),
    service: a.service,
    env: a.env,
    version: a.version,
    resource: a.resource,
    hits: a.hits,
    errors: a.errors,
    durSum: a.durSum,
    durMin: Number.isFinite(a.durMin) ? a.durMin : 0,
    durMax: a.durMax,
    http2xx: a.h2,
    http3xx: a.h3,
    http4xx: a.h4,
    http5xx: a.h5,
    hist: sketchToJson(a.hist),
  }));
  for (const part of chunks(values, UPSERT_CHUNK)) {
    await db
      .insert(apmStats)
      .values(part)
      .onConflictDoUpdate({
        target: [apmStats.res, apmStats.service, apmStats.ts, apmStats.env, apmStats.resource, apmStats.version],
        set: {
          hits: sql`${apmStats.hits} + ${ex('hits')}`,
          errors: sql`${apmStats.errors} + ${ex('errors')}`,
          durSum: sql`${apmStats.durSum} + ${ex('dur_sum')}`,
          durMin: sql`least(${apmStats.durMin}, ${ex('dur_min')})`,
          durMax: sql`greatest(${apmStats.durMax}, ${ex('dur_max')})`,
          http2xx: sql`${apmStats.http2xx} + ${ex('http_2xx')}`,
          http3xx: sql`${apmStats.http3xx} + ${ex('http_3xx')}`,
          http4xx: sql`${apmStats.http4xx} + ${ex('http_4xx')}`,
          http5xx: sql`${apmStats.http5xx} + ${ex('http_5xx')}`,
          hist: mergedHist,
        },
      });
  }
}

export async function upsertDeps(db: Db, map: Map<string, DepAgg>): Promise<void> {
  if (!map.size) return;
  const values = [...map.entries()].sort(byKeyOrder).map(([, a]) => ({
    res: a.res,
    ts: new Date(a.ts),
    caller: a.caller,
    env: a.env,
    callee: a.callee,
    kind: a.kind,
    peer: a.peer,
    calleeType: a.calleeType,
    calls: a.calls,
    errors: a.errors,
    durSum: a.durSum,
  }));
  for (const part of chunks(values, UPSERT_CHUNK)) {
    await db
      .insert(apmDeps)
      .values(part)
      .onConflictDoUpdate({
        target: [apmDeps.res, apmDeps.ts, apmDeps.caller, apmDeps.env, apmDeps.callee, apmDeps.kind, apmDeps.peer],
        set: {
          calls: sql`${apmDeps.calls} + ${ex('calls')}`,
          errors: sql`${apmDeps.errors} + ${ex('errors')}`,
          durSum: sql`${apmDeps.durSum} + ${ex('dur_sum')}`,
          calleeType: ex('callee_type'),
        },
      });
  }
}

async function upsertCatalog(db: Db, inserted: StoredSpanRow[]): Promise<void> {
  const services = new Map<string, { service: string; env: string; type: string; language: string | null; first: number; last: number }>();
  const versions = new Map<string, { service: string; env: string; version: string; first: number; last: number }>();
  for (const { span: s, isEntry } of inserted) {
    const env = s.env ?? '';
    const startMs = s.startUs / 1000;
    const endMs = startMs + s.durationMs;
    const key = `${s.service}|${env}`;
    let svc = services.get(key);
    if (!svc) services.set(key, (svc = { service: s.service, env, type: 'custom', language: null, first: startMs, last: endMs }));
    svc.first = Math.min(svc.first, startMs);
    svc.last = Math.max(svc.last, endMs);
    svc.language ??= s.language;
    if (isEntry && s.serviceType && SERVICE_TYPE_RANK[s.serviceType]! > SERVICE_TYPE_RANK[svc.type]!) svc.type = s.serviceType;
    if (s.version) {
      const vkey = `${key}|${s.version}`;
      const v = versions.get(vkey);
      if (!v) versions.set(vkey, { service: s.service, env, version: s.version, first: startMs, last: endMs });
      else {
        v.first = Math.min(v.first, startMs);
        v.last = Math.max(v.last, endMs);
      }
    }
  }
  const rank = (col: SQL) => sql`(case ${col} when 'web' then 3 when 'rpc' then 2 when 'queue' then 1 else 0 end)`;
  const svcValues = [...services.entries()].sort(byKeyOrder).map(([, v]) => ({
    service: v.service,
    env: v.env,
    type: v.type,
    language: v.language,
    firstSeenAt: new Date(v.first),
    lastSeenAt: new Date(v.last),
  }));
  for (const part of chunks(svcValues, UPSERT_CHUNK)) {
    await db
      .insert(apmServices)
      .values(part)
      .onConflictDoUpdate({
        target: [apmServices.service, apmServices.env],
        set: {
          type: sql`case when ${rank(sql`excluded.type`)} > ${rank(sql`${apmServices.type}`)} then excluded.type else ${apmServices.type} end`,
          language: sql`coalesce(${apmServices.language}, excluded.language)`,
          firstSeenAt: sql`least(${apmServices.firstSeenAt}, excluded.first_seen_at)`,
          lastSeenAt: sql`greatest(${apmServices.lastSeenAt}, excluded.last_seen_at)`,
        },
      });
  }
  const verValues = [...versions.entries()].sort(byKeyOrder).map(([, v]) => ({
    service: v.service,
    env: v.env,
    version: v.version,
    firstSeenAt: new Date(v.first),
    lastSeenAt: new Date(v.last),
  }));
  for (const part of chunks(verValues, UPSERT_CHUNK)) {
    await db
      .insert(apmVersions)
      .values(part)
      .onConflictDoUpdate({
        target: [apmVersions.service, apmVersions.env, apmVersions.version],
        set: {
          firstSeenAt: sql`least(${apmVersions.firstSeenAt}, excluded.first_seen_at)`,
          lastSeenAt: sql`greatest(${apmVersions.lastSeenAt}, excluded.last_seen_at)`,
        },
      });
  }
}

const SAMPLE_ATTRIBUTES = [
  'http.method',
  'http.request.method',
  'http.route',
  'http.url',
  'url.full',
  'url.path',
  'http.status_code',
  'http.response.status_code',
  'db.system',
  'db.statement',
  'messaging.system',
  'rpc.service',
  'rpc.method',
  'user.id',
  'enduser.id',
];

function errorSample(s: NormalizedSpan): Record<string, unknown> {
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    service: s.service,
    name: s.name,
    resource: s.resource,
    kind: s.kind,
    env: s.env,
    host: s.host,
    version: s.version,
    timestamp: Math.floor(s.startUs / 1000),
    durationMs: s.durationMs,
    httpStatus: s.httpStatus,
    type: s.error?.type ?? null,
    message: s.error?.message ?? null,
    stack: s.error?.stack ?? null,
    attributes: Object.fromEntries(SAMPLE_ATTRIBUTES.filter((k) => s.attributes[k] !== undefined).map((k) => [k, s.attributes[k]])),
  };
}

async function upsertIssues(db: Db, issues: Map<string, IssueAgg>): Promise<void> {
  if (!issues.size) return;
  const values = [...issues.values()]
    .sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1))
    .map((i) => ({
      fingerprint: i.fingerprint,
      service: i.service,
      env: i.env,
      errorType: i.type,
      message: i.message,
      culprit: i.culprit,
      status: 'open',
      count: i.count,
      firstSeenAt: new Date(Math.floor(i.firstUs / 1000)),
      lastSeenAt: new Date(Math.floor(i.lastUs / 1000)),
      lastTraceId: i.lastTraceId,
      sample: i.sample,
      resource: i.resource,
    }));
  // A resolved issue that occurs after it was resolved is reopened and flagged as a regression;
  // ignored issues keep counting but stay ignored.
  const regressed = sql`(${errorIssues.status} = 'resolved' and excluded.last_seen_at > coalesce(${errorIssues.resolvedAt}, '-infinity'::timestamptz))`;
  const newer = sql`(excluded.last_seen_at >= ${errorIssues.lastSeenAt})`;
  for (const part of chunks(values, UPSERT_CHUNK)) {
    await db
      .insert(errorIssues)
      .values(part)
      .onConflictDoUpdate({
        target: errorIssues.fingerprint,
        set: {
          count: sql`${errorIssues.count} + excluded.count`,
          firstSeenAt: sql`least(${errorIssues.firstSeenAt}, excluded.first_seen_at)`,
          lastSeenAt: sql`greatest(${errorIssues.lastSeenAt}, excluded.last_seen_at)`,
          lastTraceId: sql`case when ${newer} then excluded.last_trace_id else ${errorIssues.lastTraceId} end`,
          sample: sql`case when ${newer} then excluded.sample else ${errorIssues.sample} end`,
          message: sql`case when ${newer} then excluded.message else ${errorIssues.message} end`,
          env: sql`case when ${newer} then excluded.env else ${errorIssues.env} end`,
          resource: sql`case when ${newer} then excluded.resource else ${errorIssues.resource} end`,
          status: sql`case when ${regressed} then 'open' else ${errorIssues.status} end`,
          regressedAt: sql`case when ${regressed} then now() else ${errorIssues.regressedAt} end`,
          resolvedAt: sql`case when ${regressed} then null else ${errorIssues.resolvedAt} end`,
        },
      });
  }
}

async function upsertErrorStats(db: Db, inserted: StoredSpanRow[]): Promise<void> {
  const counts = new Map<string, { fingerprint: string; ts: number; env: string; count: number }>();
  for (const r of inserted) {
    if (!r.fingerprint) continue;
    const weight = r.weight ?? 1;
    const ts = bucket(r.span.startUs / 1000, 60);
    const env = r.span.env ?? '';
    const key = `${r.fingerprint}|${ts}|${env}`;
    const c = counts.get(key);
    if (c) c.count += weight;
    else counts.set(key, { fingerprint: r.fingerprint, ts, env, count: weight });
  }
  const values = [...counts.entries()].sort(byKeyOrder).map(([, c]) => ({ fingerprint: c.fingerprint, ts: new Date(c.ts), env: c.env, count: c.count }));
  for (const part of chunks(values, UPSERT_CHUNK)) {
    await db
      .insert(errorStats)
      .values(part)
      .onConflictDoUpdate({ target: [errorStats.fingerprint, errorStats.ts, errorStats.env], set: { count: sql`${errorStats.count} + excluded.count` } });
  }
}

// ------------------------------------------------------------------------------------------ writeSpans

/** True when an error span opens or counts towards an error-tracking issue. */
function tracksIssue(s: NormalizedSpan, isEntry: boolean): boolean {
  // Failing synthetic checks are reported by their monitors, not as error-tracking issues.
  if (!s.error || s.service === SYNTHETICS_SERVICE) return false;
  // Exceptions anywhere; bare error statuses only on service entry spans (a failing client call is
  // reported by the callee or by the caller's own entry span).
  return s.error.hasException || isEntry;
}

/** Plans the rows for a batch: entry detection, pending links and error fingerprints. */
export function planBatch(normalized: NormalizedSpan[]): StoredSpanRow[] {
  const byId = new Map<string, NormalizedSpan>();
  for (const s of normalized) byId.set(`${s.traceId}:${s.spanId}`, s);
  return normalized.map((s) => {
    const parent = s.parentSpanId ? byId.get(`${s.traceId}:${s.parentSpanId}`) : undefined;
    const isEntry = !s.parentSpanId || s.kind === 'server' || s.kind === 'consumer' || (parent !== undefined && parent.service !== s.service);
    const linkPending = Boolean(s.parentSpanId) && !parent && (s.kind === 'server' || s.kind === 'consumer');
    if (!tracksIssue(s, isEntry)) return { span: s, isEntry, linkPending, fingerprint: null, culprit: null };
    const fp = fingerprintError({ service: s.service, type: s.error!.type, message: s.error!.message, stack: s.error!.stack, resource: s.resource });
    return { span: s, isEntry, linkPending, fingerprint: fp.fingerprint, culprit: fp.culprit };
  });
}

function spanRow(r: StoredSpanRow) {
  const s = r.span;
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId,
    service: s.service,
    name: s.name,
    resource: s.resource,
    kind: s.kind,
    startTime: sql`${isoMicros(s.startUs)}::timestamptz`,
    durationMs: s.durationMs,
    status: s.status,
    statusMessage: s.statusMessage,
    isEntry: r.isEntry,
    env: s.env,
    host: s.host,
    version: s.version,
    httpStatus: s.httpStatus,
    peerService: s.peerService,
    attributes: s.attributes,
    resourceAttributes: s.resourceAttributes,
    events: s.events as unknown as Record<string, unknown>[],
    links: s.links as unknown as Record<string, unknown>[],
    errorFingerprint: r.fingerprint,
    weight: r.weight ?? 1,
  };
}

function pendingLinkRow(r: StoredSpanRow) {
  const s = r.span;
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId!,
    service: s.service,
    kind: s.kind,
    peerService: s.peerService,
    status: s.status,
    durationMs: s.durationMs,
    env: s.env,
    startTime: sql`${isoMicros(s.startUs)}::timestamptz`,
  };
}

export interface WriteSpansOptions {
  /**
   * false: update the trace metrics, dependencies, service catalog and error tracking without storing
   * the spans, as for traces dropped by ingestion sampling (and for seeding long histories). Parents
   * must be in the same batch, and re-sending such spans counts them again.
   */
  keep?: boolean;
  /**
   * Adjusted count: each span stands for this many spans (a positive integer, default 1), as for
   * spans sampled 1-in-N upstream or a history simulated at a reduced rate. Trace metrics,
   * dependency stats and error counts are scaled; stored spans are not duplicated, and dependency
   * edges resolved later from pending links count once.
   */
  weight?: number;
}
// SpanInput.weight and SpanInput.keep override these options span by span, so one batch can mix
// sampled and unsampled traces (and kept and counted-only ones) without being split.

/**
 * Stores spans. Invalid spans are rejected individually (never thrown); re-sending a span that is
 * already stored is accepted without changing it or counting it again. Throws only on database errors.
 */
export async function writeSpans(ctx: Ctx, input: SpanInput[], opts: WriteSpansOptions = {}): Promise<WriteResult> {
  // Observability pipelines at the ingest edge, for the spans to be stored (counted-only spans skip
  // them); dropped spans count as accepted and still feed trace metrics, without being stored even
  // when they ask to be kept.
  let piped: { records: SpanInput[]; dropped: number } | null = null;
  if (opts.keep !== false && Array.isArray(input) && input.length) {
    const countedOnly = input.filter((s) => s?.keep === false);
    const kept = countedOnly.length ? input.filter((s) => s?.keep !== false) : input;
    if (kept.length) {
      piped = await applyPipelines(ctx, 'spans', kept, (dropped) => writeSpans(ctx, dropped.map((s) => ({ ...s, keep: false })), { ...opts, keep: false }));
      input = countedOnly.length ? [...piped.records, ...countedOnly] : piped.records;
    }
  }
  const errors: string[] = [];
  let rejected = 0;
  const normalized: NormalizedSpan[] = [];
  const raws: SpanInput[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  const now = Date.now();
  for (const raw of Array.isArray(input) ? input : []) {
    let res: ReturnType<typeof normalizeSpan>;
    try {
      res = normalizeSpan(raw, now);
    } catch (err) {
      res = { ok: false, error: `invalid span: ${errorMessage(err)}` };
    }
    if (!res.ok) {
      rejected++;
      if (errors.length < 10) errors.push(res.error);
      continue;
    }
    const key = `${res.span.traceId}:${res.span.spanId}`;
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    normalized.push(res.span);
    raws.push(raw);
  }
  const result = (accepted: number): WriteResult => ({ accepted: accepted + (piped?.dropped ?? 0), rejected, ...(errors.length ? { errors } : {}) });
  if (!normalized.length) return result(duplicates);

  const llm = await prepareLlmSpans(ctx, normalized, raws);
  const planned = planBatch(normalized);
  const byKey = new Map(planned.map((r) => [`${r.span.traceId}:${r.span.spanId}`, r]));

  const batchKeep = opts.keep !== false;
  const batchWeight = clampWeight(opts.weight) ?? 1;
  planned.forEach((r, i) => {
    const raw = raws[i]!;
    r.weight = clampWeight(raw.weight) ?? batchWeight;
    r.keep = typeof raw.keep === 'boolean' ? raw.keep : batchKeep;
  });
  const toStore = planned.filter((r) => r.keep);
  let counted: StoredSpanRow[] = [];
  let spanErrors: StoredSpanRow[] = [];
  const dsm = prepareDataStreams(ctx, normalized, (key) => byKey.get(key)?.weight ?? batchWeight);
  await ctx.db.transaction(async (tx) => {
    // Counted-only spans always count (re-sending them counts them again); stored ones only once.
    const inserted: StoredSpanRow[] = planned.filter((r) => !r.keep);
    for (const part of chunks(toStore, INSERT_CHUNK)) {
      const ids = await tx.insert(spans).values(part.map(spanRow)).onConflictDoNothing().returning({ traceId: spans.traceId, spanId: spans.spanId });
      for (const id of ids) {
        const r = byKey.get(`${id.traceId}:${id.spanId}`);
        if (r) inserted.push(r);
      }
    }
    if (llm) await llm.commit(tx);
    if (dsm) await dsm.commit(tx);
    counted = inserted;
    if (!inserted.length) return;
    for (const part of chunks(
      inserted.filter((r) => r.keep && r.linkPending && r.span.parentSpanId),
      INSERT_CHUNK,
    )) {
      await tx.insert(apmPendingLinks).values(part.map(pendingLinkRow)).onConflictDoNothing();
    }

    const stats = new Map<string, StatAgg>();
    const deps = new Map<string, DepAgg>();
    const issues = new Map<string, IssueAgg>();
    for (const r of inserted) {
      const s = r.span;
      const weight = r.weight ?? 1;
      if (r.isEntry) addStat(stats, s, weight);
      if (s.peerService) {
        addDep(
          deps,
          {
          caller: s.service,
          env: s.env ?? '',
          callee: s.peerService,
          kind: 'peer',
          peer: '',
          calleeType: s.peerType ?? 'http',
          atMs: s.startUs / 1000,
            error: s.status === 'error',
            durationMs: s.durationMs,
          },
          weight,
        );
      }
      const parent = s.parentSpanId ? byKey.get(`${s.traceId}:${s.parentSpanId}`) : undefined;
      if (parent && r.isEntry) {
        const edge = edgeForPair(parent.span, s);
        if (edge) addDep(deps, edge, weight);
      }
      if (r.fingerprint && s.error) {
        const cur = issues.get(r.fingerprint);
        if (!cur) {
          issues.set(r.fingerprint, {
            fingerprint: r.fingerprint,
            service: s.service,
            env: s.env,
            type: s.error.type,
            message: s.error.message,
            culprit: r.culprit,
            resource: s.resource,
            count: weight,
            firstUs: s.startUs,
            lastUs: s.startUs,
            lastTraceId: s.traceId,
            sample: errorSample(s),
          });
        } else {
          cur.count += weight;
          cur.firstUs = Math.min(cur.firstUs, s.startUs);
          if (s.startUs >= cur.lastUs) {
            cur.lastUs = s.startUs;
            cur.lastTraceId = s.traceId;
            cur.message = s.error.message;
            cur.env = s.env;
            cur.resource = s.resource;
            cur.sample = errorSample(s);
          }
        }
      }
    }
    await upsertStats(tx, stats);
    await upsertDeps(tx, deps);
    await upsertCatalog(tx, inserted);
    await upsertIssues(tx, issues);
    await upsertErrorStats(tx, inserted);
    spanErrors = inserted.filter((r) => r.fingerprint && r.span.error);
  });
  // Taps take one weight and keep flag per batch; spans now carry their own.
  const tapGroups = new Map<string, { weight: number; kept: boolean; spans: StoredSpanRow[] }>();
  for (const r of counted) {
    const weight = r.weight ?? 1;
    const kept = r.keep !== false;
    const key = `${weight}|${kept}`;
    const g = tapGroups.get(key);
    if (g) g.spans.push(r);
    else tapGroups.set(key, { weight, kept, spans: [r] });
  }
  for (const g of tapGroups.values()) tapSpans(ctx.db, g);
  // Unified error tracking (best effort, never fails the write).
  if (spanErrors.length) await recordSpanErrors(ctx, spanErrors);

  return result(normalized.length + duplicates);
}
