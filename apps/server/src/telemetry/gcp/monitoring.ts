// Cloud Monitoring metrics: lists the metric descriptors of each enabled prefix (cached for an
// hour), then reads every metric type with projects.timeSeries.list, aligned to its sample
// period, paged, and converted to Opsvorn samples named like Datadog's (gcp.<service>.<path>).
// Each metric type keeps a cursor so every aligned period is written exactly once (after a restart,
// from the account's last write); types without data are re-checked every half hour instead of
// every poll. Types whose series count explodes are read through a cross-series reducer that drops
// their highest-cardinality labels.
import type { Ctx } from '../../engine/context';
import { type CloudCounter, gcpMetricName, gcpServiceLabel } from '../../shared/gcp';
import { usageMeter } from '../intake/usage';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import type { MetricKind } from '../types';
import { regionOf } from './resource';
import { CloudApiError, type CloudHttp, runLimited } from './http';

export const MONITORING_API = 'https://monitoring.googleapis.com';
const DESCRIPTORS_TTL_MS = 3600_000;
const DESCRIPTORS_RETRY_MS = 10 * 60_000;
/** Types that returned no series are read again after this long. */
const EMPTY_RECHECK_MS = 30 * 60_000;
const MAX_CATCH_UP_MS = 3600_000;
const MAX_INGEST_DELAY_S = 600;
const MAX_PAGES = 20;
const PAGE_SIZE = 10_000;
/** Above this many series a type is grouped with a cross-series reducer from the next poll on. */
export const SERIES_CAP = 2000;
const CONCURRENCY = 8;
const MAX_WARNINGS = 8;
const MAX_USER_LABELS = 20;
const MAX_TYPES_PER_PREFIX = 1000;

export interface GcpApi {
  http: CloudHttp;
  token(signal: AbortSignal): Promise<string>;
  projectId: string;
  endpointUrl?: string;
  signal: AbortSignal;
}

export interface GcpMetricDescriptor {
  type: string;
  metricKind: 'GAUGE' | 'DELTA' | 'CUMULATIVE';
  valueType: 'BOOL' | 'INT64' | 'DOUBLE' | 'DISTRIBUTION';
  unit: string | null;
  description: string | null;
  /** Seconds between samples written by Google (alignment period). */
  periodS: number;
  /** Seconds before data is visible. */
  ingestDelayS: number;
}

interface RawDescriptor {
  type?: string;
  metricKind?: string;
  valueType?: string;
  unit?: string;
  description?: string;
  launchStage?: string;
  metadata?: { samplePeriod?: string; ingestDelay?: string; launchStage?: string };
}

export interface GcpMetricState {
  /** `error` is the failure of the last listing (rethrown until it is retried). */
  descriptors: Map<string, { defs: GcpMetricDescriptor[]; at: number; error: Error | null }>;
  /** Metric type → end of the last period written (epoch ms). */
  cursors: Map<string, number>;
  /** Metric type → when to read it again after it returned nothing. */
  empty: Map<string, number>;
  /** Metric type → fields to group by (it had more than SERIES_CAP series). */
  reduce: Map<string, { groupBy: string[]; dropped: string[] }>;
  /** Set by the first poll: the account's last write before then (NaN when unknown). */
  restartAt?: number;
}

export const newGcpMetricState = (): GcpMetricState => ({ descriptors: new Map(), cursors: new Map(), empty: new Map(), reduce: new Map() });

/** "60s" / "0.5s" → seconds (null when not a duration). */
export function durationSeconds(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)s$/.exec(v.trim());
  return m ? Number(m[1]) : null;
}

const NUMERIC = new Set(['BOOL', 'INT64', 'DOUBLE', 'DISTRIBUTION']);
const KINDS = new Set(['GAUGE', 'DELTA', 'CUMULATIVE']);

/** The descriptors Opsvorn can read (numeric values, not deprecated), with their periods. */
export function usableDescriptor(raw: RawDescriptor): GcpMetricDescriptor | null {
  if (!raw.type || !gcpMetricName(raw.type)) return null;
  if (!NUMERIC.has(raw.valueType ?? '') || !KINDS.has(raw.metricKind ?? '')) return null;
  const stage = raw.launchStage ?? raw.metadata?.launchStage;
  if (stage === 'DEPRECATED' || stage === 'PRELAUNCH') return null;
  const sample = durationSeconds(raw.metadata?.samplePeriod) ?? 60;
  // Periods are whole minutes between 1 minute and 1 hour (daily samples land in one hourly period).
  const periodS = Math.min(3600, Math.max(60, Math.round(sample / 60) * 60));
  return {
    type: raw.type,
    metricKind: raw.metricKind as GcpMetricDescriptor['metricKind'],
    valueType: raw.valueType as GcpMetricDescriptor['valueType'],
    unit: raw.unit || null,
    description: raw.description ? raw.description.slice(0, 500) : null,
    periodS,
    ingestDelayS: Math.min(MAX_INGEST_DELAY_S, durationSeconds(raw.metadata?.ingestDelay) ?? 0),
  };
}

const UNITS: Record<string, string> = {
  s: 'second',
  ms: 'millisecond',
  us: 'microsecond',
  ns: 'nanosecond',
  min: 'minute',
  h: 'hour',
  d: 'day',
  By: 'byte',
  kBy: 'kibibyte',
  KiBy: 'kibibyte',
  MBy: 'mebibyte',
  MiBy: 'mebibyte',
  GBy: 'gibibyte',
  GiBy: 'gibibyte',
  bit: 'bit',
  '%': 'percent',
  // A fraction shown as a percentage by Google (0.42 is 42 %).
  '10^2.%': 'fraction',
  'By/s': 'byte/second',
  's{CPU}': 'second',
  's{idle}': 'second',
  '1/s': 'count/second',
};

/** Dimensionless metrics Google documents as fractions, like GKE's `kubernetes.io/node/cpu/allocatable_utilization`. */
const FRACTION_TYPE = /utilization$/;

/**
 * Opsvorn unit of a Cloud Monitoring (UCUM) unit; "1" and annotations like "{request}" have none,
 * except that a dimensionless utilization metric is a fraction.
 */
export function gcpUnit(unit: string | null | undefined, type?: string): string | null {
  if (!unit) return null;
  if (unit === '1' && type && FRACTION_TYPE.test(type)) return 'fraction';
  if (UNITS[unit]) return UNITS[unit]!;
  const bare = unit.replace(/\{[^}]*\}/g, '');
  return UNITS[bare] ?? null;
}

/** Aligner of a metric (null: read raw points). */
export function alignerOf(d: Pick<GcpMetricDescriptor, 'metricKind' | 'valueType'>): string | null {
  if (d.metricKind === 'GAUGE') {
    if (d.valueType === 'DISTRIBUTION') return null;
    return d.valueType === 'BOOL' ? 'ALIGN_FRACTION_TRUE' : 'ALIGN_MEAN';
  }
  return 'ALIGN_DELTA';
}

/** Opsvorn kind of a metric: gauges stay gauges, deltas and cumulatives become per-period counts. */
export function kindOf(d: Pick<GcpMetricDescriptor, 'metricKind' | 'valueType'>): MetricKind {
  if (d.valueType === 'DISTRIBUTION') return 'distribution';
  return d.metricKind === 'GAUGE' ? 'gauge' : 'count';
}

interface RawDistribution {
  count?: string | number;
  mean?: number;
  range?: { min?: number; max?: number };
  bucketOptions?: {
    linearBuckets?: { numFiniteBuckets?: number; width?: number; offset?: number };
    exponentialBuckets?: { numFiniteBuckets?: number; growthFactor?: number; scale?: number };
    explicitBuckets?: { bounds?: number[] };
  };
  bucketCounts?: Array<string | number>;
}

interface RawPoint {
  interval?: { startTime?: string; endTime?: string };
  value?: { boolValue?: boolean; int64Value?: string | number; doubleValue?: number; distributionValue?: RawDistribution };
}

interface RawSeries {
  metric?: { type?: string; labels?: Record<string, string> };
  resource?: { type?: string; labels?: Record<string, string> };
  metadata?: { userLabels?: Record<string, string>; systemLabels?: Record<string, unknown> };
  valueType?: string;
  points?: RawPoint[];
}

/** Bucket boundaries of a distribution (finite buckets between them; underflow and overflow outside). */
export function bucketBounds(o: RawDistribution['bucketOptions']): number[] | null {
  if (!o) return null;
  const MAX = 500;
  if (o.explicitBuckets?.bounds?.length) {
    const b = o.explicitBuckets.bounds.map(Number);
    return b.length <= MAX + 1 && b.every(Number.isFinite) ? b : null;
  }
  if (o.linearBuckets) {
    const n = Number(o.linearBuckets.numFiniteBuckets);
    const width = Number(o.linearBuckets.width);
    const offset = Number(o.linearBuckets.offset ?? 0);
    if (!(n > 0 && n <= MAX && width > 0 && Number.isFinite(offset))) return null;
    return Array.from({ length: n + 1 }, (_, i) => offset + width * i);
  }
  if (o.exponentialBuckets) {
    const n = Number(o.exponentialBuckets.numFiniteBuckets);
    const g = Number(o.exponentialBuckets.growthFactor);
    const scale = Number(o.exponentialBuckets.scale);
    if (!(n > 0 && n <= MAX && g > 1 && scale > 0)) return null;
    const b = Array.from({ length: n + 1 }, (_, i) => scale * g ** i);
    return b.every(Number.isFinite) ? b : null;
  }
  return null;
}

/**
 * A distribution value → a summary (count, sum, min, max) and its histogram. Min and max come from
 * `range` when Google sends it, else from the edges of the outermost non-empty buckets.
 */
export function distributionDetail(d: RawDistribution): Pick<MetricSampleInput, 'summary' | 'histogram'> | null {
  const count = Number(d.count ?? 0);
  if (!(count > 0) || !Number.isFinite(count)) return null;
  const mean = Number(d.mean ?? 0);
  if (!Number.isFinite(mean)) return null;
  const sum = mean * count;
  const bounds = bucketBounds(d.bucketOptions);
  let histogram: { bounds: number[]; counts: number[] } | undefined;
  let min = Number(d.range?.min);
  let max = Number(d.range?.max);
  const hasRange = Number.isFinite(min) && Number.isFinite(max) && (min !== 0 || max !== 0);
  if (bounds && Array.isArray(d.bucketCounts) && d.bucketCounts.length) {
    const counts = Array.from({ length: bounds.length + 1 }, (_, i) => {
      const c = Number(d.bucketCounts![i] ?? 0);
      return Number.isFinite(c) && c > 0 ? c : 0;
    });
    // Counts beyond the overflow bucket would be a malformed payload: fold them into it.
    for (let i = bounds.length + 1; i < d.bucketCounts.length; i++) counts[bounds.length]! += Math.max(0, Number(d.bucketCounts[i]) || 0);
    histogram = { bounds, counts };
    if (!hasRange) {
      const firstI = counts.findIndex((c) => c > 0);
      const lastI = counts.length - 1 - [...counts].reverse().findIndex((c) => c > 0);
      if (firstI >= 0) {
        min = firstI === 0 ? Math.min(bounds[0]!, mean) : bounds[firstI - 1]!;
        max = lastI >= bounds.length ? Math.max(bounds[bounds.length - 1]!, mean) : bounds[lastI]!;
      }
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || (!hasRange && !histogram)) {
    min = mean;
    max = mean;
  }
  if (min > mean) min = mean;
  if (max < mean) max = mean;
  return { summary: { count, sum, min, max }, ...(histogram && { histogram }) };
}

const TAG_KEY_RE = /[^a-z0-9_.\-/]+/g;
const tagKey = (k: string) => k.toLowerCase().replace(TAG_KEY_RE, '_').slice(0, 100);

/** The resource label that names the service, the same one GCP logs use for `service`. */
const SERVICE_LABEL: Record<string, string> = {
  cloud_run_revision: 'service_name',
  cloud_run_job: 'job_name',
  cloud_function: 'function_name',
  gae_app: 'module_id',
  k8s_container: 'container_name',
};

/** Series tags: resource labels, metric labels, the region, the service and the resource's user labels. */
export function seriesTags(series: RawSeries, accountTags: Record<string, string>): { tags: Record<string, string>; host: string | null } {
  const tags: Record<string, string> = { ...accountTags };
  const set = (k: string, v: unknown) => {
    if (v === undefined || v === null || v === '') return;
    const key = tagKey(k);
    if (key && Object.keys(tags).length < 48) tags[key] = String(v).slice(0, 200);
  };
  const user = series.metadata?.userLabels ?? {};
  let n = 0;
  for (const [k, v] of Object.entries(user)) {
    if (n++ >= MAX_USER_LABELS) break;
    set(k, v);
  }
  const r = series.resource?.labels ?? {};
  const m = series.metric?.labels ?? {};
  for (const [k, v] of Object.entries(r)) set(k, v);
  for (const [k, v] of Object.entries(m)) set(k, v);
  const location = r.zone ?? r.location ?? r.region ?? null;
  if (location && !tags.region) set('region', regionOf(location));
  const type = series.resource?.type;
  const serviceLabel = type ? SERVICE_LABEL[type] : undefined;
  if (serviceLabel && !tags.service) set('service', r[serviceLabel]);
  const host = type === 'gce_instance' ? (m.instance_name ?? r.instance_id ?? null) : type === 'k8s_node' ? (r.node_name ?? null) : null;
  return { tags, host };
}

function numberOf(v: RawPoint['value']): number | null {
  if (!v) return null;
  if (typeof v.doubleValue === 'number') return v.doubleValue;
  if (v.int64Value !== undefined) {
    const n = Number(v.int64Value);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v.boolValue === 'boolean') return v.boolValue ? 1 : 0;
  // Proto3 JSON omits zero values: an empty value object of a numeric series is 0.
  return Object.keys(v).length === 0 ? 0 : null;
}

/** Samples of one series' points with end times in (from, to]. */
export function seriesSamples(series: RawSeries, d: GcpMetricDescriptor, name: string, accountTags: Record<string, string>, from: number, to: number): MetricSampleInput[] {
  const { tags, host } = seriesTags(series, accountTags);
  const kind = kindOf(d);
  const unit = gcpUnit(d.unit, d.type);
  const out: MetricSampleInput[] = [];
  for (const p of series.points ?? []) {
    const ts = Date.parse(p.interval?.endTime ?? '');
    if (!Number.isFinite(ts) || ts <= from || ts > to) continue;
    const base = { name, kind, timestamp: ts, tags, host, unit, description: d.description };
    if (kind === 'distribution') {
      const dist = p.value?.distributionValue;
      const detail = dist ? distributionDetail(dist) : null;
      if (detail) out.push({ ...base, value: detail.summary!.sum / detail.summary!.count, ...detail });
      continue;
    }
    const v = numberOf(p.value);
    if (v !== null && Number.isFinite(v)) out.push({ ...base, value: v });
  }
  return out;
}

/**
 * Fields to group a type by when it has too many series: drops its highest-cardinality labels
 * (as seen in this poll's series) until the remaining combinations fit under `cap`.
 */
export function reducerPlan(series: RawSeries[], cap = SERIES_CAP): { groupBy: string[]; dropped: string[] } | null {
  if (series.length <= cap) return null;
  const fields = new Map<string, Set<string>>();
  const values = series.map((s) => {
    const row = new Map<string, string>();
    for (const [k, v] of Object.entries(s.resource?.labels ?? {})) row.set(`resource.label.${k}`, v);
    for (const [k, v] of Object.entries(s.metric?.labels ?? {})) row.set(`metric.label.${k}`, v);
    for (const [k, v] of row) {
      let set = fields.get(k);
      if (!set) fields.set(k, (set = new Set()));
      set.add(v);
    }
    return row;
  });
  let keep = [...fields.keys()];
  const dropped: string[] = [];
  const combos = () => new Set(values.map((row) => keep.map((k) => row.get(k) ?? '').join('\u0000'))).size;
  while (keep.length && combos() > cap) {
    keep.sort((a, b) => fields.get(b)!.size - fields.get(a)!.size);
    // Project and location are cheap and identify where data comes from: drop them last.
    const victim = keep.find((k) => !/^resource\.label\.(project_id|zone|location|region)$/.test(k)) ?? keep[0]!;
    keep = keep.filter((k) => k !== victim);
    dropped.push(victim);
  }
  return { groupBy: keep.sort(), dropped };
}

/** Cross-series reducer of a type: sums for counts and distributions, means for gauges. */
export const reducerOf = (d: GcpMetricDescriptor) => (d.metricKind === 'GAUGE' && d.valueType !== 'DISTRIBUTION' ? 'REDUCE_MEAN' : 'REDUCE_SUM');

const base = (api: GcpApi) => (api.endpointUrl ?? MONITORING_API).replace(/\/+$/, '');

async function get<T>(api: GcpApi, url: string, what: string): Promise<{ body: T | null; bytes: number }> {
  const res = await api.http.request<T>(url, { headers: { authorization: `Bearer ${await api.token(api.signal)}` }, signal: api.signal, what });
  return { body: res.body, bytes: res.bytes };
}

/** Explains the errors of a project that isn't set up for the poller. */
export function monitoringHint(err: unknown, who: string, projectId: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (err instanceof CloudApiError) {
    if (err.code === 'SERVICE_DISABLED' || /has not been used in project|is disabled/i.test(msg)) {
      return `The Cloud Monitoring API is disabled in project ${projectId}: enable it (gcloud services enable monitoring.googleapis.com --project ${projectId}). (${msg})`;
    }
    if (err.status === 403 || err.code === 'PERMISSION_DENIED') {
      return `${who[0]!.toUpperCase()}${who.slice(1)} can't read metrics of project ${projectId}: grant it the Monitoring Viewer role (gcloud projects add-iam-policy-binding ${projectId} --member serviceAccount:<email> --role roles/monitoring.viewer). (${msg})`;
    }
    if (err.status === 404) return `Project ${projectId} was not found: check the project id. (${msg})`;
  }
  return msg;
}

/** Descriptors of one prefix, cached for an hour (failures are retried after ten minutes). */
export async function listDescriptors(api: GcpApi, state: GcpMetricState, prefix: string, now = Date.now()): Promise<{ defs: GcpMetricDescriptor[]; calls: number; bytes: number }> {
  const hit = state.descriptors.get(prefix);
  if (hit && now - hit.at < (hit.error ? DESCRIPTORS_RETRY_MS : DESCRIPTORS_TTL_MS)) {
    if (hit.error) throw hit.error;
    return { defs: hit.defs, calls: 0, bytes: 0 };
  }
  const defs: GcpMetricDescriptor[] = [];
  let calls = 0;
  let bytes = 0;
  let pageToken = '';
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ filter: `metric.type = starts_with("${prefix}/")`, pageSize: '1000' });
      if (pageToken) q.set('pageToken', pageToken);
      const res = await get<{ metricDescriptors?: RawDescriptor[]; nextPageToken?: string }>(
        api,
        `${base(api)}/v3/projects/${encodeURIComponent(api.projectId)}/metricDescriptors?${q}`,
        `list ${prefix} metric descriptors`,
      );
      calls++;
      bytes += res.bytes;
      for (const raw of res.body?.metricDescriptors ?? []) {
        const d = usableDescriptor(raw);
        if (d && defs.length < MAX_TYPES_PER_PREFIX) defs.push(d);
      }
      pageToken = res.body?.nextPageToken ?? '';
      if (!pageToken) break;
    }
  } catch (err) {
    if (api.signal.aborted || (err instanceof CloudApiError && err.status === 401)) throw err;
    // Keep serving the previous list for a while when a refresh fails.
    if (hit && !hit.error) {
      state.descriptors.set(prefix, { ...hit, at: now - DESCRIPTORS_TTL_MS + DESCRIPTORS_RETRY_MS });
      return { defs: hit.defs, calls, bytes };
    }
    state.descriptors.set(prefix, { defs: [], at: now, error: err instanceof Error ? err : new Error(String(err)) });
    throw err;
  }
  state.descriptors.set(prefix, { defs, at: now, error: null });
  return { defs, calls, bytes };
}

export interface GcpCollectOptions {
  prefixes: string[];
  intervalSeconds: number;
  accountTags: Record<string, string>;
  state: GcpMetricState;
  /** When data was last written (persisted), so a restart neither re-reads written periods nor skips missed ones. */
  lastDataAt?: string | null;
  now?: number;
}

export interface GcpCollectResult {
  points: number;
  rejected: number;
  types: number;
  /** Types read this poll (the rest had no new period or are waiting for a re-check). */
  read: number;
  series: number;
  /** Time series Cloud Monitoring bills for this poll: per timeSeries.list call, the series it returned, at least one. */
  billable: number;
  okCalls: number;
  failedCalls: number;
  bytes: number;
  byPrefix: CloudCounter[];
  warnings: string[];
  /** The first failed request, for a hint when nothing could be read. */
  firstError?: unknown;
}

/** One poll of every enabled prefix. */
export async function collectGcpMetrics(ctx: Ctx, api: GcpApi, opts: GcpCollectOptions): Promise<GcpCollectResult> {
  const now = opts.now ?? Date.now();
  const { state } = opts;
  const out: GcpCollectResult = { points: 0, rejected: 0, types: 0, read: 0, series: 0, billable: 0, okCalls: 0, failedCalls: 0, bytes: 0, byPrefix: [], warnings: [] };
  const warn = (m: string) => {
    if (out.warnings.length < MAX_WARNINGS) out.warnings.push(m);
  };
  const jobs: Array<{ prefix: string; def: GcpMetricDescriptor }> = [];
  for (const prefix of opts.prefixes) {
    try {
      const res = await listDescriptors(api, state, prefix, now);
      out.okCalls += res.calls;
      out.bytes += res.bytes;
      for (const def of res.defs) jobs.push({ prefix, def });
    } catch (err) {
      if (api.signal.aborted || (err instanceof CloudApiError && err.status === 401)) throw err;
      out.failedCalls++;
      out.firstError ??= err;
      warn(`${gcpServiceLabel(prefix)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  out.types = jobs.length;
  const points = new Map<string, number>();
  const live = new Set(jobs.map((j) => j.def.type));
  // Periods that ended before the last write since Opsvorn started were stored before (a last write
  // "in the future", from clock skew, counts as now).
  state.restartAt ??= opts.lastDataAt ? Math.min(Date.parse(opts.lastDataAt), now) : Number.NaN;
  const restartAt = state.restartAt;

  await runLimited(jobs, CONCURRENCY, api.signal, async ({ prefix, def }) => {
    const name = gcpMetricName(def.type)!;
    if ((state.empty.get(def.type) ?? 0) > now) return;
    const periodMs = def.periodS * 1000;
    const end = Math.floor((now - def.ingestDelayS * 1000) / periodMs) * periodMs;
    const firstWindow = Math.max(2 * periodMs, opts.intervalSeconds * 1000);
    const resumeAt = Number.isFinite(restartAt) ? Math.floor((restartAt - def.ingestDelayS * 1000) / periodMs) * periodMs : end - firstWindow;
    const from = Math.max(state.cursors.get(def.type) ?? resumeAt, end - MAX_CATCH_UP_MS);
    if (end <= from) return;
    out.read++;
    const aligner = alignerOf(def);
    const reduce = state.reduce.get(def.type);
    const all: RawSeries[] = [];
    const samples: MetricSampleInput[] = [];
    let pageToken = '';
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const q = new URLSearchParams({
          filter: `metric.type = "${def.type}"`,
          'interval.startTime': new Date(from).toISOString(),
          'interval.endTime': new Date(end).toISOString(),
          pageSize: String(PAGE_SIZE),
        });
        if (aligner) {
          q.set('aggregation.alignmentPeriod', `${def.periodS}s`);
          q.set('aggregation.perSeriesAligner', aligner);
          if (reduce) {
            q.set('aggregation.crossSeriesReducer', reducerOf(def));
            for (const f of reduce.groupBy) q.append('aggregation.groupByFields', f);
          }
        }
        if (pageToken) q.set('pageToken', pageToken);
        const res = await get<{ timeSeries?: RawSeries[]; nextPageToken?: string; executionErrors?: Array<{ message?: string }> }>(
          api,
          `${base(api)}/v3/projects/${encodeURIComponent(api.projectId)}/timeSeries?${q}`,
          `read ${def.type}`,
        );
        out.okCalls++;
        out.bytes += res.bytes;
        out.billable += Math.max(1, res.body?.timeSeries?.length ?? 0);
        for (const s of res.body?.timeSeries ?? []) {
          all.push(s);
          for (const sample of seriesSamples(s, def, name, opts.accountTags, from, end)) samples.push(sample);
        }
        const execErr = res.body?.executionErrors?.find((e) => e.message)?.message;
        if (execErr) warn(`${def.type}: ${execErr}`);
        pageToken = res.body?.nextPageToken ?? '';
        if (!pageToken) break;
        if (page === MAX_PAGES - 1) warn(`${def.type}: more than ${MAX_PAGES} pages of series; the rest were skipped`);
      }
    } catch (err) {
      if (api.signal.aborted) throw err;
      if (err instanceof CloudApiError && err.status === 401) throw err;
      out.failedCalls++;
      out.firstError ??= err;
      // A reducer that Google refuses (e.g. a label that is not groupable) is dropped.
      if (reduce && err instanceof CloudApiError && err.status === 400) state.reduce.delete(def.type);
      warn(`${def.type}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    out.series += all.length;
    if (!all.length) state.empty.set(def.type, now + EMPTY_RECHECK_MS);
    else state.empty.delete(def.type);
    if (!reduce) {
      const plan = reducerPlan(all);
      if (plan) {
        state.reduce.set(def.type, plan);
        warn(`${def.type} has ${all.length.toLocaleString('en-US')} series: from the next poll it is grouped without ${plan.dropped.map((f) => f.replace(/^(resource|metric)\.label\./, '')).join(', ')}`);
      }
    }
    if (samples.length) {
      const res = await ingestMetrics(ctx, samples, { maxPastMs: now - from + 10 * 60_000, now });
      usageMeter(ctx).record('metrics', 'gcp', samples.length, 0, res.rejected);
      out.points += res.accepted;
      out.rejected += res.rejected;
      points.set(prefix, (points.get(prefix) ?? 0) + res.accepted);
    }
    state.cursors.set(def.type, end);
  });
  if (api.signal.aborted) throw api.signal.reason instanceof Error ? api.signal.reason : new Error('The poll was aborted');

  // Forget state of types that are gone (prefix removed or metric retired).
  for (const map of [state.cursors, state.empty, state.reduce]) for (const type of map.keys()) if (!live.has(type)) map.delete(type);
  usageMeter(ctx).record('metrics', 'gcp', 0, out.bytes);
  out.byPrefix = [...points].map(([key, count]) => ({ key, label: gcpServiceLabel(key), count })).sort((a, b) => b.count - a.count);
  return out;
}

