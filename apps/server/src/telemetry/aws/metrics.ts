// CloudWatch datapoints (from metric streams or GetMetricData) → Opsvorn metric samples, and the
// write path for everything AWS sends (metrics, logs, change events, EC2 hosts).
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { awsDimensionTag, awsMetricName, awsStatSuffix } from '../../shared/aws';
import { METRIC_LIMITS } from '../../shared/metrics';
import { recordHosts } from '../hosts/store';
import { type ChangeEventInput, recordChangeEvents } from '../intake/changes';
import { type Delivery, deliver, StoreUnavailableError } from '../intake/deliver';
import { usageMeter } from '../intake/usage';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import type { LogInput, WriteResult } from '../types';
import { TtlLru } from './state';
import { awsUnit } from './units';

/** One CloudWatch metric for one period, with any of its statistics. */
export interface CloudWatchDatum {
  namespace: string;
  metricName: string;
  dimensions: Record<string, string>;
  /** Start of the period, epoch ms. */
  timestamp: number;
  account?: string | null;
  region?: string | null;
  unit?: string | null;
  count?: number;
  sum?: number;
  min?: number;
  max?: number;
  /** Other statistics by CloudWatch name (p99, p99.9, TM(10%:90%), IQM…). */
  extra?: Record<string, number>;
}

/** Datapoints accept timestamps this old (metric streams retry, the poller reads closed periods). */
export const AWS_MAX_PAST_MS = 3 * 3600_000;
const MAX_EXTRA_STATS = 20;
const MAX_RESOURCE_TAGS = 20;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Tags of a datapoint: region, aws_account and one per dimension (lowercased names). */
export function datumTags(d: CloudWatchDatum, resourceTags?: Record<string, string>): Record<string, string> {
  const tags: Record<string, string> = {};
  if (resourceTags) {
    let n = 0;
    for (const [k, v] of Object.entries(resourceTags)) {
      if (n++ >= MAX_RESOURCE_TAGS) break;
      tags[k] = v;
    }
  }
  for (const [k, v] of Object.entries(d.dimensions)) {
    const key = awsDimensionTag(k);
    if (key && Object.keys(tags).length < METRIC_LIMITS.tags - 4) tags[key] = String(v).slice(0, METRIC_LIMITS.tagValueLength);
  }
  if (d.region) tags.region = d.region;
  if (d.account) tags.aws_account = d.account;
  return tags;
}

/**
 * Converts a datapoint into one distribution sample carrying SampleCount/Sum/Minimum/Maximum as
 * a summary (so avg/sum/min/max/count all work on the same metric) plus one gauge per extra
 * statistic, named `<metric>.<stat>` (aws.lambda.duration.p99).
 */
export function datumToSamples(d: CloudWatchDatum, resourceTags?: Record<string, string>): MetricSampleInput[] {
  const name = awsMetricName(d.namespace, d.metricName);
  const tags = datumTags(d, resourceTags);
  const host = d.namespace === 'AWS/EC2' && d.dimensions.InstanceId ? d.dimensions.InstanceId : null;
  const unit = awsUnit(d.unit);
  const out: MetricSampleInput[] = [];
  const count = finite(d.count) ? d.count : null;
  if (count !== null && count > 0) {
    let sum = finite(d.sum) ? d.sum : null;
    let min = finite(d.min) ? d.min : null;
    let max = finite(d.max) ? d.max : null;
    // Fill missing statistics conservatively (e.g. a stream configured without some of them).
    if (sum === null) sum = min !== null && max !== null ? ((min + max) / 2) * count : (min ?? max ?? 0) * count;
    if (min === null) min = max ?? sum / count;
    if (max === null) max = Math.max(min, sum / count);
    if (min > max) [min, max] = [max, min];
    out.push({ name, kind: 'distribution', timestamp: d.timestamp, value: sum / count, summary: { count, sum, min, max }, tags, host, unit });
  }
  if (d.extra) {
    let n = 0;
    for (const [stat, value] of Object.entries(d.extra)) {
      if (!finite(value) || n++ >= MAX_EXTRA_STATS) continue;
      out.push({ name: `${name}.${awsStatSuffix(stat)}`, kind: 'gauge', timestamp: d.timestamp, value, tags: { ...tags }, host, unit });
    }
  }
  return out;
}

// ---------------------------------------------------------------- writes

/** Stores metric samples (accepting AWS_MAX_PAST_MS of delay) and records usage. Throws StoreUnavailableError (503). */
export async function storeAwsMetrics(ctx: Ctx, samples: MetricSampleInput[], bytes: number, received = samples.length): Promise<Delivery> {
  let result: WriteResult = { accepted: 0, rejected: 0 };
  if (samples.length) {
    try {
      result = await ingestMetrics(ctx, samples, { maxPastMs: AWS_MAX_PAST_MS });
    } catch (err) {
      ctx.log.error(`aws: storing ${samples.length} metrics failed: ${errorMessage(err)}`);
      throw new StoreUnavailableError('metrics');
    }
  }
  const total = Math.max(received, samples.length);
  const rejected = Math.min(total, Math.max(0, Number(result.rejected) || 0));
  usageMeter(ctx).record('metrics', 'aws', total, bytes, rejected);
  return { received: total, accepted: total - rejected, rejected, errors: (result.errors ?? []).slice(0, 5) };
}

export async function storeAwsLogs(ctx: Ctx, logs: LogInput[], bytes: number, invalid = 0, errors: string[] = []): Promise<Delivery> {
  return deliver(ctx, 'logs', 'aws', { records: logs, invalid, errors }, bytes);
}

/** Change events are deduplicated by the sink (dedupKey), so a retried request stores them once. */
export async function storeChangeEvents(ctx: Ctx, events: ChangeEventInput[]): Promise<number> {
  if (!events.length) return 0;
  try {
    return await recordChangeEvents(ctx, events);
  } catch (err) {
    ctx.log.error(`aws: storing ${events.length} change events failed: ${errorMessage(err)}`);
    throw new StoreUnavailableError('logs');
  }
}

const hostsSeen = new WeakMap<Ctx, TtlLru<true>>();

/** Records the EC2 instances behind AWS/EC2 datapoints in the host inventory (at most once a minute each). */
export async function noteEc2Hosts(ctx: Ctx, samples: MetricSampleInput[]): Promise<void> {
  let seen = hostsSeen.get(ctx);
  if (!seen) {
    seen = new TtlLru<true>(50_000, 60_000);
    hostsSeen.set(ctx, seen);
  }
  const now = Date.now();
  const reports = new Map<string, { name: string; region?: string; seenAt: number; tags: Record<string, string> }>();
  for (const s of samples) {
    if (!s.host || !s.name.startsWith('aws.ec2.')) continue;
    if (seen.get(s.host)) continue;
    // Datapoints describe a closed period: a recent one means the instance is running now.
    const seenAt = s.timestamp > now - 15 * 60_000 ? now : s.timestamp;
    const prev = reports.get(s.host);
    if (!prev || seenAt > prev.seenAt) {
      const tags: Record<string, string> = {};
      for (const [k, v] of Object.entries(s.tags)) if (k !== 'instanceid' && k !== 'host') tags[k] = v;
      reports.set(s.host, { name: s.host, region: s.tags.region, seenAt, tags });
    }
  }
  if (!reports.size) return;
  for (const name of reports.keys()) seen.set(name, true);
  try {
    await recordHosts(
      ctx,
      [...reports.values()].map((r) => ({
        name: r.name,
        source: 'aws',
        agent: false,
        seenAt: r.seenAt,
        tags: r.tags,
        meta: { cloud: { provider: 'aws', ...(r.region ? { region: r.region } : {}) } },
      })),
    );
  } catch (err) {
    for (const name of reports.keys()) seen.delete(name);
    ctx.log.warn(`aws: recording EC2 hosts failed: ${errorMessage(err)}`);
  }
}
