// Shared fixtures for the generated metrics tests: log records, definitions loaded into the live
// taps, and metric totals read back through the telemetry query path.
import type { Ctx } from '../src/engine/context';
import type { GenMetricInput } from '../src/shared/genmetrics';
import { createDefinition, type DefinitionRow } from '../src/telemetry/genmetrics/definitions';
import { flushGenMetrics, genMetricsLiveStats, reloadGenMetrics } from '../src/telemetry/genmetrics/live';
import { runTelemetryQuery } from '../src/telemetry/query';
import type { LogInput } from '../src/telemetry/types';

export const MIN = 60_000;
export const HOUR = 60 * MIN;

export function logRec(over: Partial<LogInput> = {}): LogInput {
  return { timestamp: Date.now() - MIN, status: 'info', message: 'hello', service: 'web', host: 'web-1', source: 'app', env: 'prod', attributes: {}, tags: {}, traceId: null, spanId: null, ...over };
}

export type DefineInput = Partial<GenMetricInput> & Pick<GenMetricInput, 'name' | 'source'>;

/**
 * Creates a definition and loads it into the live taps. Live counting starts at `now`, by default
 * 10 minutes ago, so events of the last minutes count.
 */
export async function define(ctx: Ctx, input: DefineInput, opts: { now?: number; backfillMs?: number } = {}): Promise<DefinitionRow> {
  const row = await createDefinition(ctx, { query: '', measure: { type: 'count' }, groupBy: [], ...input }, null, opts.backfillMs ? { ms: opts.backfillMs } : null, opts.now ?? Date.now() - 10 * MIN);
  await reloadGenMetrics(ctx);
  return row;
}

/** Flushes the live aggregates and checks that the flush wrote without errors. */
export async function flush(ctx: Ctx): Promise<void> {
  const before = genMetricsLiveStats(ctx)?.errors ?? 0;
  await flushGenMetrics(ctx);
  const stats = genMetricsLiveStats(ctx);
  if (stats && stats.errors > before) throw new Error(`generated metrics flush failed: ${stats.lastError}`);
}

const groupKey = (g: Record<string, string>) =>
  Object.entries(g)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join(',') || '*';

export interface Range {
  from?: number;
  to?: number;
}

const rangeOf = (r: Range) => {
  const to = r.to ?? Date.now() + 15 * MIN;
  return { from: r.from ?? to - 6 * HOUR, to };
};

/**
 * Runs a metric query through the telemetry query path at a 1-minute step (raw points) and sums the
 * points of each series, keyed by group ("status:error", "env:prod,team:pay", or "*" when ungrouped).
 * These assertions bypass chart sharing so a second read sees a just-flushed write.
 */
export async function totals(ctx: Ctx, query: string, range: Range = {}): Promise<Record<string, number>> {
  const res = await runTelemetryQuery(ctx, { source: 'metrics', query }, { ...rangeOf(range), step: MIN, maxPoints: 1500, fresh: true });
  const out: Record<string, number> = {};
  for (const s of res.series) {
    const sum = s.points.reduce((acc, [, v]) => acc + (v ?? 0), 0);
    out[groupKey(s.group)] = (out[groupKey(s.group)] ?? 0) + sum;
  }
  return out;
}

/** The only non-null point of an ungrouped query (events written at one timestamp). */
export async function single(ctx: Ctx, query: string, range: Range = {}): Promise<number> {
  const res = await runTelemetryQuery(ctx, { source: 'metrics', query }, { ...rangeOf(range), step: MIN, maxPoints: 1500, fresh: true });
  const values = res.series.flatMap((s) => s.points.map(([, v]) => v)).filter((v): v is number => v !== null);
  if (values.length !== 1) throw new Error(`${query}: expected one point, got ${JSON.stringify(values)}`);
  return values[0]!;
}
