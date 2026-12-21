// Wire-independent OTLP model produced by both the protobuf and the JSON decoders.
import type { Attrs, AttrValue } from './common';

export interface OtlpScope {
  name: string;
  version: string;
  attributes: Attrs;
}

export interface OtlpScoped<T> {
  scope: OtlpScope;
  items: T[];
}

export interface OtlpResourceGroup<T> {
  resource: Attrs;
  scopes: Array<OtlpScoped<T>>;
}

export interface OtlpSpanEvent {
  timeNs: bigint;
  name: string;
  attributes: Attrs;
}

export interface OtlpSpanLink {
  traceId: string;
  spanId: string;
  traceState: string;
  attributes: Attrs;
}

export interface OtlpSpan {
  /** Hex as received (validated during conversion). */
  traceId: string;
  spanId: string;
  traceState: string;
  parentSpanId: string;
  name: string;
  kind: number;
  startNs: bigint;
  endNs: bigint;
  attributes: Attrs;
  events: OtlpSpanEvent[];
  links: OtlpSpanLink[];
  statusCode: number;
  statusMessage: string;
}

export interface OtlpLogRecord {
  timeNs: bigint;
  observedNs: bigint;
  severityNumber: number;
  severityText: string;
  body: AttrValue | undefined;
  attributes: Attrs;
  traceId: string;
  spanId: string;
  eventName: string;
}

interface PointBase {
  attributes: Attrs;
  startNs: bigint;
  timeNs: bigint;
  flags: number;
}

export interface OtlpNumberPoint extends PointBase {
  value: number;
}

export interface OtlpHistogramPoint extends PointBase {
  count: number;
  sum: number | null;
  bucketCounts: number[];
  bounds: number[];
  min: number | null;
  max: number | null;
}

export interface OtlpExpBuckets {
  offset: number;
  counts: number[];
}

export interface OtlpExpHistogramPoint extends PointBase {
  count: number;
  sum: number | null;
  scale: number;
  zeroCount: number;
  positive: OtlpExpBuckets;
  negative: OtlpExpBuckets;
  min: number | null;
  max: number | null;
}

export interface OtlpSummaryPoint extends PointBase {
  count: number;
  sum: number;
  quantiles: Array<{ quantile: number; value: number }>;
}

export const Temporality = { UNSPECIFIED: 0, DELTA: 1, CUMULATIVE: 2 } as const;

export type OtlpMetricData =
  | { type: 'gauge'; points: OtlpNumberPoint[] }
  | { type: 'sum'; points: OtlpNumberPoint[]; temporality: number; monotonic: boolean }
  | { type: 'histogram'; points: OtlpHistogramPoint[]; temporality: number }
  | { type: 'exponential_histogram'; points: OtlpExpHistogramPoint[]; temporality: number }
  | { type: 'summary'; points: OtlpSummaryPoint[] }
  | { type: 'empty' };

export interface OtlpMetric {
  name: string;
  description: string;
  unit: string;
  data: OtlpMetricData;
}

export type OtlpTraces = Array<OtlpResourceGroup<OtlpSpan>>;
export type OtlpLogs = Array<OtlpResourceGroup<OtlpLogRecord>>;
export type OtlpMetrics = Array<OtlpResourceGroup<OtlpMetric>>;

/** DataPointFlags.FLAG_NO_RECORDED_VALUE */
export const FLAG_NO_RECORDED_VALUE = 1;

/** Number of data points in a metrics request (for partial-success accounting). */
export function countDataPoints(groups: OtlpMetrics): number {
  let n = 0;
  for (const g of groups) for (const s of g.scopes) for (const m of s.items) if (m.data.type !== 'empty') n += m.data.points.length;
  return n;
}

export function countItems<T>(groups: Array<OtlpResourceGroup<T>>): number {
  let n = 0;
  for (const g of groups) for (const s of g.scopes) n += s.items.length;
  return n;
}
