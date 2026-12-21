/**
 * data_streams.* metrics, so dashboards, SLOs and metric monitors work on streams data:
 * throughput, errors, latency (edge and full pathway) and payload size are written as deltas whenever
 * stats are written (late links included); lag in offsets and seconds is a gauge sampled every minute.
 */
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { allGroupLags, loadBacklog, loadRates } from './lag';
import { sketchHistogram, type Sketch } from './sketch';
import { chunks, HOUR_MS, iso, MINUTE_MS, num, rows, textArray } from './sql';
import type { StatsAccumulator, StatsSource } from './write';

export const DSM_METRICS = [
  'data_streams.throughput',
  'data_streams.errors',
  'data_streams.latency',
  'data_streams.payload_size',
  'data_streams.lag_offsets',
  'data_streams.lag_seconds',
] as const;

/** Span checkpoints link minutes to hours after the fact and Datadog buckets arrive up to a day late. */
const MAX_PAST_MS = 26 * HOUR_MS;
/** Span-derived deltas are skipped for nodes a Datadog tracer reported in this window (never both). */
const DD_PREFERRED_WINDOW_MS = 15 * MINUTE_MS;

interface PathwayTags {
  service: string;
  direction: string;
  system: string;
  destination: string;
  group_name: string;
}

function distribution(name: string, unit: string, description: string, sketch: Sketch, base: { timestamp: number; tags: Record<string, string> }): MetricSampleInput | null {
  const h = sketchHistogram(sketch);
  if (!h || !(h.count > 0)) return null;
  return {
    ...base,
    name,
    kind: 'distribution',
    value: h.sum / h.count,
    summary: { count: h.count, sum: h.sum, min: h.min, max: h.max },
    histogram: { bounds: h.bounds, counts: h.counts },
    unit,
    description,
  };
}

/** Converts minute aggregates (deltas) to metric samples. */
export function statsSamples(minutes: ReturnType<StatsAccumulator['minutes']>, pathways: Map<string, PathwayTags>, skipNodes: Set<string> = new Set()): MetricSampleInput[] {
  const out: MetricSampleInput[] = [];
  for (const m of minutes) {
    if (skipNodes.has(m.node)) continue;
    const p = pathways.get(m.pathway);
    if (!p) continue;
    const tags: Record<string, string> = { service: p.service, type: p.system, topic: p.destination, direction: p.direction, pathway: m.pathway };
    if (p.group_name) tags.group = p.group_name;
    if (m.env) tags.env = m.env;
    const base = { timestamp: m.ts, tags };
    out.push({ ...base, name: 'data_streams.throughput', kind: 'count', value: m.messages, unit: 'message', description: 'Messages produced or consumed at a data streams pathway node' });
    if (m.errors > 0) out.push({ ...base, name: 'data_streams.errors', kind: 'count', value: m.errors, unit: 'message', description: 'Messages whose produce or consume span failed' });
    const edge = distribution('data_streams.latency', 'millisecond', 'Data streams latency: edge (queue or in-service time) and full (since the pathway started)', m.edge, {
      ...base,
      tags: { ...tags, pathway_type: 'edge' },
    });
    if (edge) out.push(edge);
    const full = distribution('data_streams.latency', 'millisecond', 'Data streams latency: edge (queue or in-service time) and full (since the pathway started)', m.path, {
      ...base,
      tags: { ...tags, pathway_type: 'full' },
    });
    if (full) out.push(full);
    const size = distribution('data_streams.payload_size', 'byte', 'Message payload size', m.payload, base);
    if (size) out.push(size);
  }
  return out;
}

/** Writes the metrics for stats that were just committed. Never throws (metrics are best effort). */
export async function emitStatsMetrics(ctx: Pick<Ctx, 'db'> & { log?: Ctx['log'] }, acc: StatsAccumulator, source: StatsSource, now = Date.now()): Promise<number> {
  try {
    const minutes = acc.minutes();
    if (!minutes.length) return 0;
    const pathways = new Map<string, PathwayTags>();
    for (const part of chunks([...new Set(minutes.map((m) => m.pathway))], 2000)) {
      const found = await rows<PathwayTags & { hash: string }>(
        ctx.db,
        sql`select hash, service, direction, system, destination, group_name from dsm_pathways where hash = any(${textArray(part)}::text[])`,
      );
      for (const r of found) pathways.set(r.hash, r);
    }
    const skip = new Set<string>();
    if (source === 'spans') {
      for (const part of chunks([...new Set(minutes.map((m) => m.node))], 2000)) {
        const found = await rows<{ node: string }>(
          ctx.db,
          sql`select distinct node from dsm_stats where res = 60 and source = 'dd' and ts >= ${iso(now - DD_PREFERRED_WINDOW_MS)}::timestamptz and node = any(${textArray(part)}::text[])`,
        );
        for (const r of found) skip.add(r.node);
      }
    }
    const samples = statsSamples(minutes, pathways, skip);
    if (!samples.length) return 0;
    const res = await ingestMetrics(ctx, samples, { maxPastMs: MAX_PAST_MS, now });
    return res.accepted;
  } catch (err) {
    ctx.log?.warn('dsm metrics failed', { err: err instanceof Error ? err.message : String(err) });
    return 0;
  }
}

/** dsm.metrics: lag gauges per consumer group (or queue) at `now`. */
export async function emitLagMetrics(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<number> {
  const data = await loadBacklog(ctx.db, { from: now - 30 * MINUTE_MS, to: now });
  if (!data.groups.length && !data.queues.length) return 0;
  const rates = await loadRates(ctx.db, now);
  const samples: MetricSampleInput[] = [];
  for (const g of allGroupLags(data, now, rates)) {
    const tags: Record<string, string> = { type: g.system, topic: g.topic };
    if (g.group) tags.group = g.group;
    if (g.env) tags.env = g.env;
    samples.push({ name: 'data_streams.lag_offsets', kind: 'gauge', timestamp: now, value: g.lag, tags, unit: 'message', description: 'Messages a consumer group is behind (offsets) or waiting in a queue' });
    if (g.lagSeconds !== null) {
      samples.push({ name: 'data_streams.lag_seconds', kind: 'gauge', timestamp: now, value: Math.round(g.lagSeconds * 1000) / 1000, tags, unit: 'second', description: 'How long the oldest unconsumed message has been waiting' });
    }
  }
  if (!samples.length) return 0;
  const res = await ingestMetrics(ctx, samples, { now });
  return res.accepted;
}

/** Counts of the samples written per metric (tests and the setup page). */
export async function dsmMetricSeriesCount(ctx: Pick<Ctx, 'db'>): Promise<Record<string, number>> {
  const found = await rows<{ name: string; n: unknown }>(
    ctx.db,
    sql`select name, count(*) as n from metric_series where name = any(${textArray([...DSM_METRICS])}::text[]) group by name`,
  );
  return Object.fromEntries(found.map((r) => [r.name, num(r.n)]));
}
