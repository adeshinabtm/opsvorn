// Azure Monitor platform metrics: lists the subscription's resources (filtered by type, resource
// group and tags), reads each type's metric definitions (cached), then fetches one-minute
// aggregates with metrics:getBatch (50 resources × 20 metrics per call, per region) and falls
// back to the per-resource ARM metrics API when the batch endpoint can't be used. Every
// resource × metric pair keeps a cursor so each grain is written exactly once.
import type { Ctx } from '../../engine/context';
import { AZURE_BATCH_LIMITS, type AzureAccountConfig } from '../../shared/azure';
import type { CloudCounter } from '../../shared/gcp';
import { usageMeter } from '../intake/usage';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { CloudApiError, type CloudHttp, isoDurationMs, joinUrl, msToIsoDuration, runLimited } from '../gcp/http';
import { ARM_SCOPE, METRICS_SCOPE } from './auth';
import { type AzureResourceRef, parseResourceId } from './resource-id';
import { azureSample, metricTags } from './samples';

export const ARM_API = 'https://management.azure.com';
/** Returns an access token for a scope (ARM or the metrics data plane). */
export type AzureToken = (scope: string, signal: AbortSignal) => Promise<string>;

/** "West Europe" → "westeurope". */
export const normalizeLocation = (location: unknown): string => (typeof location === 'string' ? location.toLowerCase().replace(/[^a-z0-9]/g, '') : '');

const RESOURCES_API_VERSION = '2021-04-01';
const DEFINITIONS_API_VERSION = '2018-01-01';
const METRICS_API_VERSION = '2023-10-01';
const AGGREGATIONS = 'average,count,maximum,minimum,total';
const DEFINITIONS_TTL_MS = 6 * 3600_000;
const DEFINITIONS_RETRY_MS = 30 * 60_000;
/** Grains are read once they ended this long ago (Azure Monitor ingestion latency). */
export const AZURE_SETTLE_MS = 3 * 60_000;
const MAX_GRAIN_MS = 3600_000;
const MAX_RESOURCES = 5000;
const MAX_PAGES = 100;
const CONCURRENCY = 4;
/** Per-resource calls a poll may make when batches fail. */
const FALLBACK_BUDGET = 200;
/** After the batch endpoint is unreachable, use the per-resource API for this long. */
const BATCH_DOWN_MS = 3600_000;
const MAX_WARNINGS = 8;

export interface AzureResource {
  id: string;
  ref: AzureResourceRef;
  /** Lower-cased ARM type. */
  type: string;
  name: string;
  kind: string | null;
  region: string;
  tags: Record<string, string>;
}

interface RawResource {
  id?: string;
  name?: string;
  type?: string;
  kind?: string;
  location?: string;
  tags?: Record<string, string> | null;
}

export interface AzureMetricDefinition {
  name: string;
  namespace: string;
  unit: string | null;
  primary: string | null;
  grainMs: number;
  description: string | null;
}

interface RawDefinition {
  name?: { value?: string };
  namespace?: string;
  unit?: string;
  primaryAggregationType?: string;
  metricAvailabilities?: Array<{ timeGrain?: string }>;
  isDimensionRequired?: boolean;
  displayDescription?: string;
}

interface RawMetric {
  name?: { value?: string };
  unit?: string;
  errorCode?: string;
  errorMessage?: string;
  timeseries?: Array<{ metadatavalues?: Array<{ name?: { value?: string }; value?: string }>; data?: Array<Record<string, unknown>> }>;
}

/** Per-account state kept between polls. */
export interface AzureMetricState {
  definitions: Map<string, { defs: AzureMetricDefinition[]; at: number; error: Error | null }>;
  /** `resourceId|namespace|metric` → start of the next grain to read. */
  cursors: Map<string, number>;
  batchDownUntil: number;
  polls: number;
}

export const newAzureMetricState = (): AzureMetricState => ({ definitions: new Map(), cursors: new Map(), batchDownUntil: 0, polls: 0 });

export interface AzureApi {
  http: CloudHttp;
  token: AzureToken;
  subscriptionId: string;
  /** Replaces management.azure.com and the regional metrics endpoints. */
  endpointUrl?: string;
  signal: AbortSignal;
}

const armBase = (api: AzureApi) => api.endpointUrl ?? ARM_API;

async function armGet<T>(api: AzureApi, path: string, what: string): Promise<T | null> {
  const res = await api.http.request<T>(joinUrl(armBase(api), path), {
    headers: { authorization: `Bearer ${await api.token(ARM_SCOPE, api.signal)}` },
    signal: api.signal,
    what,
  });
  return res.body;
}

/** Lists (paged) an ARM collection; only follows nextLinks to the same API. */
export async function armList<T>(api: AzureApi, path: string, what: string, maxItems = Number.POSITIVE_INFINITY): Promise<{ items: T[]; calls: number; truncated: boolean }> {
  const base = armBase(api);
  let url: string | null = joinUrl(base, path);
  const items: T[] = [];
  let calls = 0;
  for (let page = 0; url && page < MAX_PAGES && items.length < maxItems; page++) {
    const res: { body: { value?: T[]; nextLink?: string } | null } = await api.http.request<{ value?: T[]; nextLink?: string }>(url, {
      headers: { authorization: `Bearer ${await api.token(ARM_SCOPE, api.signal)}` },
      signal: api.signal,
      what,
    });
    calls++;
    items.push(...(res.body?.value ?? []));
    const next = res.body?.nextLink ? new URL(res.body.nextLink, base) : null;
    url = next && next.origin === new URL(base).origin ? next.href : null;
  }
  return { items: items.slice(0, maxItems), calls, truncated: items.length > maxItems || url !== null };
}

export interface ResourceFilter {
  resourceTypes: string[];
  resourceGroups: string[];
  resourceTags: Record<string, string>;
}

export function resourceMatches(r: { type: string; ref: AzureResourceRef; tags: Record<string, string> }, filter: ResourceFilter): boolean {
  if (filter.resourceTypes.length && !filter.resourceTypes.includes(r.type)) return false;
  if (filter.resourceGroups.length && !filter.resourceGroups.includes(r.ref.resourceGroup ?? '')) return false;
  const tags = Object.fromEntries(Object.entries(r.tags).map(([k, v]) => [k.toLowerCase(), v]));
  for (const [k, v] of Object.entries(filter.resourceTags)) {
    const have = tags[k.toLowerCase()];
    if (have === undefined || (v !== '' && have !== v)) return false;
  }
  return true;
}

/** The subscription's resources matching the filter (one paged list, filtered here). */
export async function listResources(api: AzureApi, filter: ResourceFilter): Promise<{ resources: AzureResource[]; total: number; calls: number; truncated: boolean }> {
  const sub = `/subscriptions/${encodeURIComponent(api.subscriptionId)}`;
  const { items, calls, truncated } = await armList<RawResource>(api, `${sub}/resources?api-version=${RESOURCES_API_VERSION}`, 'list resources');
  const groups = filter.resourceGroups.map((g) => g.toLowerCase());
  const resources: AzureResource[] = [];
  for (const raw of items) {
    const ref = parseResourceId(raw.id);
    if (!ref?.type || !raw.id) continue;
    const r: AzureResource = {
      id: raw.id,
      ref,
      type: (raw.type ?? ref.type).toLowerCase(),
      name: raw.name ?? ref.name ?? '',
      kind: raw.kind ?? null,
      region: normalizeLocation(raw.location),
      tags: raw.tags ?? {},
    };
    if (!resourceMatches(r, { ...filter, resourceGroups: groups })) continue;
    if (resources.length >= MAX_RESOURCES) return { resources, total: items.length, calls, truncated: true };
    resources.push(r);
  }
  return { resources, total: items.length, calls, truncated };
}

/** Definitions of a resource's metrics that can be read without a dimension filter. */
export function parseDefinitions(type: string, raw: RawDefinition[]): AzureMetricDefinition[] {
  const out: AzureMetricDefinition[] = [];
  const seen = new Set<string>();
  for (const d of raw) {
    const name = d.name?.value;
    if (!name || d.isDimensionRequired || seen.has(name)) continue;
    const grains = (d.metricAvailabilities ?? []).map((a) => isoDurationMs(a.timeGrain)).filter((g): g is number => g !== null && g <= MAX_GRAIN_MS);
    if (!grains.length) continue;
    seen.add(name);
    out.push({
      name,
      namespace: (d.namespace || type).toLowerCase(),
      unit: d.unit ?? null,
      primary: d.primaryAggregationType ?? null,
      grainMs: Math.min(...grains),
      description: d.displayDescription ? d.displayDescription.slice(0, 500) : null,
    });
  }
  return out;
}

async function definitionsOf(api: AzureApi, state: AzureMetricState, type: string, sample: AzureResource, now: number): Promise<{ defs: AzureMetricDefinition[]; fetched: boolean; error: Error | null }> {
  const cached = state.definitions.get(type);
  if (cached && now - cached.at < (cached.error ? DEFINITIONS_RETRY_MS : DEFINITIONS_TTL_MS)) return { defs: cached.defs, fetched: false, error: cached.error };
  try {
    const body = await armGet<{ value?: RawDefinition[] }>(api, `${encodeURI(sample.id)}/providers/Microsoft.Insights/metricDefinitions?api-version=${DEFINITIONS_API_VERSION}`, `read the metric definitions of ${type}`);
    const defs = parseDefinitions(type, body?.value ?? []);
    state.definitions.set(type, { defs, at: now, error: null });
    return { defs, fetched: true, error: null };
  } catch (err) {
    if (api.signal.aborted || (err instanceof CloudApiError && err.status === 401)) throw err;
    const error = err instanceof Error ? err : new Error(String(err));
    // Keep serving stale definitions when a refresh fails.
    state.definitions.set(type, { defs: cached?.defs ?? [], at: now, error });
    return { defs: cached?.defs ?? [], fetched: true, error };
  }
}

const escapeMetricName = (name: string) => name.replace(/,/g, '%2');
const cursorKey = (resourceId: string, namespace: string, metric: string) => `${resourceId.toLowerCase()}|${namespace}|${metric}`;

interface Job {
  type: string;
  region: string;
  namespace: string;
  grainMs: number;
  defs: AzureMetricDefinition[];
  resources: AzureResource[];
}

export interface AzureCollectOptions {
  config: Pick<AzureAccountConfig, 'resourceTypes' | 'resourceGroups' | 'resourceTags' | 'backfillMinutes' | 'intervalSeconds'>;
  accountTags: Record<string, string>;
  state: AzureMetricState;
  /** When data was last written (persisted), so a restart doesn't re-read written grains. */
  lastDataAt?: string | null;
  now?: number;
}

export interface AzureCollectResult {
  points: number;
  rejected: number;
  resources: number;
  /** Resources in the subscription before filtering. */
  total: number;
  /** Points per resource type. */
  byType: CloudCounter[];
  /** Metric API calls (billable). */
  billable: number;
  /** ARM calls (resources, definitions, per-resource metrics). */
  armCalls: number;
  failedCalls: number;
  okCalls: number;
  /** Bytes of metric API responses. */
  bytes: number;
  warnings: string[];
  /** The first failed metric call (to explain a poll where every call failed). */
  firstError: unknown;
}

/** Reads the platform metrics of the subscription's resources and writes them. */
export async function collectAzureMetrics(ctx: Ctx, api: AzureApi, opts: AzureCollectOptions): Promise<AzureCollectResult> {
  const now = opts.now ?? Date.now();
  const { state } = opts;
  const out: AzureCollectResult = { points: 0, rejected: 0, resources: 0, total: 0, byType: [], billable: 0, armCalls: 0, failedCalls: 0, okCalls: 0, bytes: 0, warnings: [], firstError: null };
  const warn = (message: string) => {
    if (out.warnings.length < MAX_WARNINGS && !out.warnings.includes(message)) out.warnings.push(message);
  };
  const list = await listResources(api, opts.config);
  out.armCalls += list.calls;
  out.resources = list.resources.length;
  out.total = list.total;
  if (list.truncated) warn(`Only the first ${list.resources.length.toLocaleString('en-US')} matching resources are polled.`);

  const byType = new Map<string, AzureResource[]>();
  for (const r of list.resources) byType.set(r.type, [...(byType.get(r.type) ?? []), r]);

  const jobs: Job[] = [];
  for (const [type, resources] of byType) {
    const d = await definitionsOf(api, state, type, resources[0]!, now);
    if (d.fetched) out.armCalls++;
    if (d.error) warn(`Metric definitions of ${type}: ${d.error.message}`);
    if (d.error && !d.defs.length) {
      // Nothing can be read for the type: counts as a failed call (also while the failure is cached).
      out.failedCalls++;
      out.firstError ??= d.error;
    }
    const regions = new Map<string, AzureResource[]>();
    for (const r of resources) regions.set(r.region, [...(regions.get(r.region) ?? []), r]);
    const groups = new Map<string, AzureMetricDefinition[]>();
    for (const def of d.defs) {
      const key = `${def.namespace}|${def.grainMs}`;
      groups.set(key, [...(groups.get(key) ?? []), def]);
    }
    for (const defs of groups.values()) {
      for (let i = 0; i < defs.length; i += AZURE_BATCH_LIMITS.metrics) {
        const chunk = defs.slice(i, i + AZURE_BATCH_LIMITS.metrics);
        for (const [region, rs] of regions) {
          for (let j = 0; j < rs.length; j += AZURE_BATCH_LIMITS.resources) {
            jobs.push({ type, region, namespace: chunk[0]!.namespace, grainMs: chunk[0]!.grainMs, defs: chunk, resources: rs.slice(j, j + AZURE_BATCH_LIMITS.resources) });
          }
        }
      }
    }
  }

  const backfillMs = Math.max(0, opts.config.backfillMinutes) * 60_000;
  // A poll catches up at most this far (the backfill, but never less than two poll intervals so
  // a late poll loses nothing).
  const catchUpMs = Math.max(backfillMs, 2 * opts.config.intervalSeconds * 1000);
  // After a restart, the grains before the last write's settled edge were written already.
  const restartFloor = state.polls === 0 && opts.lastDataAt ? Date.parse(opts.lastDataAt) - AZURE_SETTLE_MS : Number.NaN;
  const points = new Map<string, number>();
  let fallbackBudget = FALLBACK_BUDGET;
  let throttled = false;

  await runLimited(jobs, CONCURRENCY, api.signal, async (job) => {
    const grain = job.grainMs;
    // Grains are read once they ended AZURE_SETTLE_MS ago; the first poll reads the backfill
    // (at least the latest grain).
    const end = Math.floor((now - AZURE_SETTLE_MS) / grain) * grain;
    let first = end - Math.max(backfillMs, grain);
    if (Number.isFinite(restartFloor)) first = Math.min(end, Math.max(first, Math.floor(restartFloor / grain) * grain));
    const oldest = end - Math.max(catchUpMs, grain);
    const cursorOf = (r: AzureResource, def: AzureMetricDefinition) => Math.max(state.cursors.get(cursorKey(r.id, job.namespace, def.name)) ?? first, oldest);
    let start = end;
    for (const r of job.resources) for (const def of job.defs) start = Math.min(start, cursorOf(r, def));
    if (start >= end) {
      // Nothing settled yet (right after a restart): remember where the next poll starts.
      for (const r of job.resources) for (const def of job.defs) state.cursors.set(cursorKey(r.id, job.namespace, def.name), cursorOf(r, def));
      return;
    }

    const results = new Map<string, RawMetric[]>();
    const done = new Set<string>();
    const useBatch = job.region && job.region !== 'global' && state.batchDownUntil <= now;
    let batchFailed = !useBatch;
    if (useBatch) {
      try {
        out.billable++;
        const batch = await getBatch(api, job, start, end);
        out.bytes += batch.bytes;
        for (const item of batch.values) {
          const id = item.resourceid?.toLowerCase();
          if (!id) continue;
          results.set(id, item.value ?? []);
          done.add(id);
        }
        out.okCalls++;
        // Resources the batch didn't mention had no data.
        for (const r of job.resources) done.add(r.id.toLowerCase());
      } catch (err) {
        if (api.signal.aborted) throw err;
        out.failedCalls++;
        out.firstError ??= err;
        if (err instanceof CloudApiError && err.status === 401) throw err;
        if (err instanceof CloudApiError && err.status === 429) {
          throttled = true;
          warn(`Azure Monitor throttled metric reads (429): ${err.message}`);
          return;
        }
        if (err instanceof CloudApiError && (err.status === 0 || err.status === 404)) state.batchDownUntil = now + BATCH_DOWN_MS;
        warn(`metrics:getBatch failed for ${job.type} in ${job.region}, using the per-resource API: ${(err as Error).message}`);
        batchFailed = true;
      }
    }
    if (batchFailed) {
      for (const r of job.resources) {
        if (throttled || api.signal.aborted) break;
        if (fallbackBudget <= 0) {
          warn('Stopped calling the per-resource metrics API for this poll (too many calls); the rest is read next poll.');
          break;
        }
        fallbackBudget--;
        try {
          out.billable++;
          out.armCalls++;
          const res = await getResourceMetrics(api, r, job, start, end);
          out.bytes += res.bytes;
          results.set(r.id.toLowerCase(), res.value);
          done.add(r.id.toLowerCase());
          out.okCalls++;
        } catch (err) {
          if (api.signal.aborted) throw err;
          out.failedCalls++;
          out.firstError ??= err;
          if (err instanceof CloudApiError && err.status === 401) throw err;
          if (err instanceof CloudApiError && err.status === 429) throttled = true;
          warn(`Metrics of ${r.name}: ${(err as Error).message}`);
        }
      }
    }

    const samples: MetricSampleInput[] = [];
    const defs = new Map(job.defs.map((d) => [d.name.toLowerCase(), d]));
    for (const r of job.resources) {
      const metrics = results.get(r.id.toLowerCase());
      if (!metrics) continue;
      const tags = { ...opts.accountTags, ...metricTags(r.ref, { region: r.region, resourceTags: r.tags, name: r.name }) };
      // The service its logs get, unless the resource or the account has a service tag.
      if (!tags.service && tags.name) tags.service = tags.name;
      const host = r.type === 'microsoft.compute/virtualmachines' ? r.name : null;
      for (const m of metrics) {
        const def = defs.get(m.name?.value?.toLowerCase() ?? '');
        if (!def || (m.errorCode && m.errorCode !== 'Success')) continue;
        const from = cursorOf(r, def);
        for (const series of m.timeseries ?? []) {
          let seriesTags = tags;
          for (const md of series.metadatavalues ?? []) {
            const k = md.name?.value?.toLowerCase().replace(/[^a-z0-9_.\-/]+/g, '_');
            if (k && md.value !== undefined) seriesTags = { ...seriesTags, [k]: String(md.value).slice(0, 200) };
          }
          for (const p of series.data ?? []) {
            const ts = Date.parse(String(p.timeStamp ?? ''));
            if (!Number.isFinite(ts) || ts < from || ts >= end) continue;
            const s = azureSample(
              r.ref,
              { name: def.name, unit: m.unit ?? def.unit, primary: def.primary, kind: r.kind, description: def.description },
              { timestamp: ts, average: p.average as number, minimum: p.minimum as number, maximum: p.maximum as number, total: p.total as number, count: p.count as number },
              seriesTags,
              host,
            );
            if (s) samples.push(s);
          }
        }
      }
    }
    if (samples.length) {
      const res = await ingestMetrics(ctx, samples, { maxPastMs: now - start + 10 * 60_000, now });
      usageMeter(ctx).record('metrics', 'azure', samples.length, 0, res.rejected);
      out.points += res.accepted;
      out.rejected += res.rejected;
      points.set(job.type, (points.get(job.type) ?? 0) + res.accepted);
    }
    for (const r of job.resources) {
      if (!done.has(r.id.toLowerCase())) continue;
      for (const def of job.defs) state.cursors.set(cursorKey(r.id, job.namespace, def.name), end);
    }
  });
  if (api.signal.aborted) throw api.signal.reason instanceof Error ? api.signal.reason : new Error('The poll was aborted');

  // Forget cursors of resources that are gone.
  const ids = new Set(list.resources.map((r) => r.id.toLowerCase()));
  for (const key of state.cursors.keys()) if (!ids.has(key.slice(0, key.indexOf('|')))) state.cursors.delete(key);
  usageMeter(ctx).record('metrics', 'azure', 0, out.bytes);
  state.polls++;
  out.byType = [...points].map(([type, count]) => ({ key: type, label: type, count })).sort((a, b) => b.count - a.count);
  return out;
}

interface BatchItem {
  resourceid?: string;
  value?: RawMetric[];
}

async function getBatch(api: AzureApi, job: Job, start: number, end: number): Promise<{ values: BatchItem[]; bytes: number }> {
  const base = api.endpointUrl ? joinUrl(api.endpointUrl, `/regions/${job.region}`) : `https://${job.region}.metrics.monitor.azure.com`;
  const q = new URLSearchParams({
    starttime: new Date(start).toISOString(),
    endtime: new Date(end).toISOString(),
    interval: msToIsoDuration(job.grainMs),
    metricnamespace: job.namespace,
    metricnames: job.defs.map((d) => escapeMetricName(d.name)).join(','),
    aggregation: AGGREGATIONS,
    'api-version': METRICS_API_VERSION,
  });
  const res = await api.http.request<{ values?: BatchItem[] }>(`${joinUrl(base, `/subscriptions/${encodeURIComponent(api.subscriptionId)}/metrics:getBatch`)}?${q}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await api.token(METRICS_SCOPE, api.signal)}` },
    body: { resourceids: job.resources.map((r) => r.id) },
    signal: api.signal,
    what: `read ${job.type} metrics in ${job.region}`,
  });
  return { values: res.body?.values ?? [], bytes: res.bytes };
}

async function getResourceMetrics(api: AzureApi, r: AzureResource, job: Job, start: number, end: number): Promise<{ value: RawMetric[]; bytes: number }> {
  const q = new URLSearchParams({
    timespan: `${new Date(start).toISOString()}/${new Date(end).toISOString()}`,
    interval: msToIsoDuration(job.grainMs),
    metricnamespace: job.namespace,
    metricnames: job.defs.map((d) => escapeMetricName(d.name)).join(','),
    aggregation: AGGREGATIONS,
    'api-version': METRICS_API_VERSION,
  });
  const res = await api.http.request<{ value?: RawMetric[] }>(joinUrl(armBase(api), `${encodeURI(r.id)}/providers/Microsoft.Insights/metrics?${q}`), {
    headers: { authorization: `Bearer ${await api.token(ARM_SCOPE, api.signal)}` },
    signal: api.signal,
    what: `read the metrics of ${r.name}`,
  });
  return { value: res.body?.value ?? [], bytes: res.bytes };
}
