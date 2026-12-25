// OTLP model → Opsvorn's normalized records (SpanInput, LogInput, MetricSample).
import type { LogInput, MetricSample, SpanInput, SpanKind } from '../types';
import { normalizeLogStatus } from '../types';
import { addTags, type Attrs, type AttrValue, isObject, mapResource, nanosToMs, nanosToUs, normalizeSpanId, normalizeTraceId, type ResourceInfo, stringifyAttr } from './common';
import type { MetricSampleInput } from '../metrics/store';
import { type CumulativeTracker, explicitSnapshot, exponentialSnapshot, type HistSnapshot, histogramLayout, summarizeHistogram } from './cumulative';
import { FLAG_NO_RECORDED_VALUE, type OtlpLogs, type OtlpMetric, type OtlpMetrics, type OtlpScope, type OtlpTraces, Temporality } from './otlp-model';
import { applySampleInfo, otelSampleInfo, type SampleInfo } from '../wire/weights';

export interface Converted<T> {
  records: T[];
  /** Items dropped as invalid during conversion. */
  invalid: number;
  /** First few reasons. */
  errors: string[];
}

const UNKNOWN_SERVICE = 'unknown_service';
const MAX_ERRORS = 5;

function noteError(errors: string[], msg: string): void {
  if (errors.length < MAX_ERRORS && !errors.includes(msg)) errors.push(msg);
}

function scopeAttributes(scope: OtlpScope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (scope.name) out['otel.scope.name'] = scope.name;
  if (scope.version) out['otel.scope.version'] = scope.version;
  return out;
}

const SPAN_KIND: Record<number, SpanKind> = { 0: 'internal', 1: 'internal', 2: 'server', 3: 'client', 4: 'producer', 5: 'consumer' };

export function convertSpans(groups: OtlpTraces): Converted<SpanInput> {
  const out: Converted<SpanInput> = { records: [], invalid: 0, errors: [] };
  // Head sampling information (opsvorn.sample_rate, tracestate ot=th, Jaeger sampler tags) → weights.
  const sampled: Array<SampleInfo | undefined> = [];
  for (const g of groups) {
    const res = mapResource(g.resource);
    for (const { scope, items } of g.scopes) {
      const scopeAttrs = scopeAttributes(scope);
      for (const s of items) {
        const traceId = normalizeTraceId(s.traceId);
        const spanId = normalizeSpanId(s.spanId);
        if (!traceId || !spanId) {
          out.invalid++;
          noteError(out.errors, `span "${s.name}" has an invalid trace or span id`);
          continue;
        }
        if (!s.startNs) {
          out.invalid++;
          noteError(out.errors, `span "${s.name}" has no start time`);
          continue;
        }
        const startUs = nanosToUs(s.startNs);
        sampled.push(otelSampleInfo(s.attributes, s.traceState));
        out.records.push({
          traceId,
          spanId,
          parentSpanId: normalizeSpanId(s.parentSpanId),
          service: res.service ?? UNKNOWN_SERVICE,
          name: s.name || '(unnamed)',
          kind: SPAN_KIND[s.kind] ?? 'internal',
          startUs,
          durationUs: s.endNs > s.startNs ? nanosToUs(s.endNs - s.startNs) : 0,
          status: s.statusCode === 2 ? 'error' : s.statusCode === 1 ? 'ok' : 'unset',
          statusMessage: s.statusMessage || null,
          env: res.env ?? null,
          host: res.host ?? null,
          version: res.version ?? null,
          attributes: { ...scopeAttrs, ...s.attributes },
          resourceAttributes: { ...res.rest },
          events: s.events.map((e) => ({ timeUs: e.timeNs ? nanosToUs(e.timeNs) : startUs, name: e.name, attributes: e.attributes })),
          links: s.links.flatMap((l) => {
            const lt = normalizeTraceId(l.traceId);
            const ls = normalizeSpanId(l.spanId);
            return lt && ls ? [{ traceId: lt, spanId: ls, attributes: l.attributes }] : [];
          }),
        });
      }
    }
  }
  applySampleInfo(out.records, sampled);
  return out;
}

/** Tags shared by every log/metric of a resource: leftover resource attributes plus version. */
function resourceTags(res: ResourceInfo): Record<string, string> {
  const tags = addTags({}, res.rest);
  if (res.version) tags.version = res.version;
  return tags;
}

/** Message and extra attributes for a log body. */
export function logBody(body: AttrValue | undefined): { message: string; attributes: Attrs } {
  if (body === undefined || body === null) return { message: '', attributes: {} };
  if (typeof body === 'string') return { message: body, attributes: {} };
  if (Array.isArray(body)) return { message: JSON.stringify(body), attributes: {} };
  if (isObject(body)) {
    const msg = typeof body.message === 'string' ? body.message : typeof body.msg === 'string' ? body.msg : null;
    return { message: msg ?? JSON.stringify(body), attributes: body as Attrs };
  }
  return { message: stringifyAttr(body), attributes: {} };
}

export function convertLogs(groups: OtlpLogs, now = Date.now()): Converted<LogInput> {
  const out: Converted<LogInput> = { records: [], invalid: 0, errors: [] };
  for (const g of groups) {
    const res = mapResource(g.resource);
    const tags = resourceTags(res);
    for (const { scope, items } of g.scopes) {
      const scopeAttrs = scopeAttributes(scope);
      for (const l of items) {
        const { message, attributes: bodyAttrs } = logBody(l.body);
        const attributes: Record<string, unknown> = { ...scopeAttrs, ...bodyAttrs, ...l.attributes };
        if (l.eventName) attributes['event.name'] = l.eventName;
        const ns = l.timeNs || l.observedNs;
        out.records.push({
          timestamp: ns ? nanosToMs(ns) : now,
          status: l.severityNumber > 0 ? normalizeLogStatus(l.severityNumber) : normalizeLogStatus(l.severityText),
          message,
          service: res.service ?? null,
          host: res.host ?? null,
          source: null,
          env: res.env ?? null,
          attributes,
          tags: { ...tags },
          traceId: normalizeTraceId(l.traceId),
          spanId: normalizeSpanId(l.spanId),
        });
      }
    }
  }
  return out;
}

/** Stable identity of an attribute set (key order independent). */
function attrsKey(attrs: Attrs): string {
  const keys = Object.keys(attrs);
  if (!keys.length) return '';
  keys.sort();
  return JSON.stringify(keys.map((k) => [k, attrs[k]]));
}

export interface MetricsConverted extends Converted<MetricSampleInput> {
  /** Data points in the request. */
  points: number;
}

/** Converts OTLP metrics; cumulative sums and histograms become deltas through `tracker`. */
export function convertMetrics(groups: OtlpMetrics, tracker: CumulativeTracker, now = Date.now()): MetricsConverted {
  const out: MetricsConverted = { records: [], invalid: 0, errors: [], points: 0 };
  for (const g of groups) {
    const res = mapResource(g.resource);
    const baseTags = resourceTags(res);
    if (res.service) baseTags.service = res.service;
    if (res.env) baseTags.env = res.env;
    const host = res.host ?? null;
    const resourceKey = attrsKey(g.resource);
    for (const { scope, items } of g.scopes) {
      for (const m of items) {
        if (m.data.type === 'empty') continue;
        out.points += m.data.points.length;
        if (!m.name) {
          out.invalid += m.data.points.length;
          noteError(out.errors, 'metric without a name');
          continue;
        }
        convertMetric(m, { baseTags, host, seriesPrefix: `otlp|${resourceKey}|${scope.name}|${m.name}|`, tracker, now, out });
      }
    }
  }
  return out;
}

interface MetricContext {
  baseTags: Record<string, string>;
  host: string | null;
  seriesPrefix: string;
  tracker: CumulativeTracker;
  now: number;
  out: MetricsConverted;
}

function convertMetric(m: OtlpMetric, c: MetricContext): void {
  const unit = m.unit || null;
  const description = m.description || null;
  const sample = (kind: MetricSample['kind'], name: string, timestamp: number, value: number, tags: Record<string, string>, summary?: MetricSample['summary']) => {
    c.out.records.push({ name, kind, timestamp, value, ...(summary ? { summary } : {}), tags, host: c.host, unit, description });
  };
  const timeOf = (ns: bigint) => (ns ? nanosToMs(ns) : c.now);
  const tagsOf = (attrs: Attrs) => addTags({ ...c.baseTags }, attrs);
  const invalid = (msg: string) => {
    c.out.invalid++;
    noteError(c.out.errors, msg);
  };
  const distribution = (s: HistSnapshot | null, tags: Record<string, string>, ts: number, clamp?: { min: number; max: number }) => {
    const summary = s && summarizeHistogram(s, clamp);
    if (!summary) return;
    // bucket counts let the store answer percentile queries (p50…p99) on OTLP histograms
    const histogram = histogramLayout(s);
    c.out.records.push({
      name: m.name,
      kind: 'distribution',
      timestamp: ts,
      value: summary.sum / summary.count,
      summary,
      tags,
      host: c.host,
      unit,
      description,
      ...(histogram ? { histogram } : {}),
    });
  };

  switch (m.data.type) {
    case 'gauge':
    case 'sum': {
      const d = m.data;
      for (const p of d.points) {
        if (p.flags & FLAG_NO_RECORDED_VALUE) continue;
        if (!Number.isFinite(p.value)) {
          invalid(`metric "${m.name}" has a non-numeric value`);
          continue;
        }
        const ts = timeOf(p.timeNs);
        const tags = tagsOf(p.attributes);
        if (d.type === 'gauge' || !d.monotonic) sample('gauge', m.name, ts, p.value, tags);
        else if (d.temporality === Temporality.DELTA) sample('count', m.name, ts, p.value, tags);
        else {
          const delta = c.tracker.counter(c.seriesPrefix + attrsKey(p.attributes), p.value, ts, p.startNs ? nanosToMs(p.startNs) : 0);
          if (delta !== null) sample('count', m.name, ts, delta, tags);
        }
      }
      return;
    }
    case 'histogram':
    case 'exponential_histogram': {
      const d = m.data;
      for (const p of d.points) {
        if (p.flags & FLAG_NO_RECORDED_VALUE) continue;
        const snap =
          'bounds' in p
            ? explicitSnapshot({ count: p.count, sum: p.sum, min: p.min, max: p.max, bounds: p.bounds, counts: p.bucketCounts })
            : exponentialSnapshot(p);
        const ts = timeOf(p.timeNs);
        const tags = tagsOf(p.attributes);
        if (d.temporality === Temporality.DELTA) distribution(snap, tags, ts);
        else {
          const delta = c.tracker.histogram(c.seriesPrefix + attrsKey(p.attributes), snap, ts, p.startNs ? nanosToMs(p.startNs) : 0);
          distribution(delta, tags, ts, { min: snap.min, max: snap.max });
        }
      }
      return;
    }
    case 'summary': {
      for (const p of m.data.points) {
        if (p.flags & FLAG_NO_RECORDED_VALUE) continue;
        const ts = timeOf(p.timeNs);
        const tags = tagsOf(p.attributes);
        const key = c.seriesPrefix + attrsKey(p.attributes);
        const startMs = p.startNs ? nanosToMs(p.startNs) : 0;
        const dCount = c.tracker.counter(`${key}|count`, p.count, ts, startMs);
        const dSum = c.tracker.counter(`${key}|sum`, Number.isFinite(p.sum) ? p.sum : 0, ts, startMs);
        if (dCount !== null && dSum !== null && dCount > 0) {
          const q0 = p.quantiles.find((q) => q.quantile === 0)?.value;
          const q1 = p.quantiles.find((q) => q.quantile === 1)?.value;
          const mean = dSum / dCount;
          const min = Number.isFinite(q0) ? Math.min(q0!, mean) : mean;
          const max = Number.isFinite(q1) ? Math.max(q1!, mean) : mean;
          sample('distribution', m.name, ts, mean, tags, { count: dCount, sum: dSum, min, max });
        }
        for (const q of p.quantiles) {
          if (!Number.isFinite(q.value) || !Number.isFinite(q.quantile)) continue;
          sample('gauge', `${m.name}.quantile`, ts, q.value, { ...tags, quantile: String(q.quantile) });
        }
      }
      return;
    }
  }
}
