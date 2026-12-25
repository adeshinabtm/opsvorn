// Azure Monitor aggregates (average, minimum, maximum, total, count over a 1-minute grain) → Opsvorn
// metric samples, for the metrics poller.
import type { MetricSampleInput } from '../metrics/store';
import { AZURE_DD_METRIC_OVERRIDES } from './dd-names';
import { azureMetricName } from '../../shared/azure';
import type { AzureResourceRef } from './resource-id';

export interface AzureAggregates {
  average?: number | null;
  minimum?: number | null;
  maximum?: number | null;
  total?: number | null;
  count?: number | null;
}

const fin = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * A distribution summary of one grain. Metrics whose primary aggregation is Total or Count
 * (requests, bytes sent…) become a single observation of that value, so `avg` reads "per
 * minute" and `sum` adds up; averaged metrics (CPU, latency…) keep Azure's sample count so
 * `avg` is the true weighted average and `min`/`max` the real extremes.
 */
export function azureSummary(a: AzureAggregates, primary?: string | null): { count: number; sum: number; min: number; max: number } | null {
  const average = fin(a.average);
  const minimum = fin(a.minimum);
  const maximum = fin(a.maximum);
  const total = fin(a.total);
  const count = fin(a.count);
  const p = primary?.toLowerCase();
  if (p === 'total' || p === 'count') {
    const v = p === 'count' ? (count ?? total) : (total ?? (average !== undefined && count !== undefined ? average * count : undefined));
    return v === undefined ? null : { count: 1, sum: v, min: v, max: v };
  }
  const n = count !== undefined && count > 0 ? count : 1;
  const sum = total !== undefined && (count === undefined || count > 0) ? total : average !== undefined ? average * n : (maximum ?? minimum) !== undefined ? (maximum ?? minimum)! * n : undefined;
  if (sum === undefined) return null;
  const mean = sum / n;
  let min = minimum ?? average ?? mean;
  let max = maximum ?? average ?? mean;
  if (min > max) [min, max] = [max, min];
  return { count: n, sum, min, max };
}

const UNITS: Record<string, string | null> = {
  count: null,
  bytes: 'byte',
  seconds: 'second',
  milliseconds: 'millisecond',
  percent: 'percent',
  countpersecond: 'count/second',
  bytespersecond: 'byte/second',
  bitspersecond: 'bit/second',
  cores: 'core',
  unspecified: null,
};

/** Opsvorn unit of an Azure Monitor unit ("Bytes" → byte, "CountPerSecond" → count/second). */
export const azureUnit = (unit: unknown): string | null => (typeof unit === 'string' ? (UNITS[unit.toLowerCase()] ?? null) : null);

/** Series tags of a resource's metrics. */
export function metricTags(ref: AzureResourceRef, extra?: { region?: string | null; resourceTags?: Record<string, string> | null; name?: string | null }): Record<string, string> {
  const tags: Record<string, string> = {};
  // Resource tags first so the identifying tags below win on conflicts.
  if (extra?.resourceTags) {
    for (const [k, v] of Object.entries(extra.resourceTags)) {
      if (Object.keys(tags).length >= 40) break;
      const key = k.toLowerCase().replace(/[^a-z0-9_.\-/]+/g, '_').slice(0, 100);
      if (key) tags[key] = String(v).slice(0, 200);
    }
  }
  tags.name = (extra?.name ?? ref.name ?? '').toLowerCase();
  if (ref.parent) tags.parent = ref.parent;
  if (ref.resourceGroup) tags.resource_group = ref.resourceGroup;
  if (ref.subscriptionId) tags.subscription_id = ref.subscriptionId;
  if (ref.type) tags.type = ref.type;
  if (extra?.region) tags.region = extra.region.toLowerCase().replace(/\s+/g, '');
  return tags;
}

export interface AzureMetricPoint extends AzureAggregates {
  timestamp: number;
}

/** One sample of a resource metric; null when the grain has no data. */
export function azureSample(
  ref: AzureResourceRef,
  metric: { name: string; unit?: unknown; primary?: string | null; kind?: string | null; description?: string | null },
  point: AzureMetricPoint,
  tags: Record<string, string>,
  host: string | null,
): MetricSampleInput | null {
  if (!ref.type) return null;
  const summary = azureSummary(point, metric.primary);
  if (!summary) return null;
  const name = azureMetricName(ref.type, metric.name, metric.kind, AZURE_DD_METRIC_OVERRIDES);
  if (!name || !/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/.test(name)) return null;
  return {
    name,
    kind: 'distribution',
    timestamp: point.timestamp,
    value: summary.sum / summary.count,
    summary,
    tags,
    host,
    unit: azureUnit(metric.unit),
    description: metric.description ?? null,
  };
}
