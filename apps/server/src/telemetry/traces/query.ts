// Composite APM queries used by the API, plus the stable exports for monitors and dashboards:
//   aggregateSpans(ctx, { query, from, to, step?, groupBy?, measure?, entryOnly?, limit?, source? })
//   apmStats(ctx, { service, env?, resource?, from, to, step? })
//   listServices(ctx, { from, to, env? })
import type { Ctx } from '../../engine/context';
import type { ApmResourceDetail, ApmServiceDetail } from '../../shared/apm';
import { listIssues } from './issues';
import { sketchTopFloor } from './sketch';
import { resourceSamples, resourceSpanSummary } from './spans';
import { DEFAULT_APDEX_T, resourceStats, serviceDependencies, serviceResources, serviceStats, serviceVersions } from './stats';

/** Slowest/error sample requests shown on the resource page. */
const SAMPLE_LIMIT = 10;

export { aggregateSpans, METRICS_MIN_RANGE } from './aggregate';
export type { AggregateSpansOptions } from './spans';
export { apmStats, listServices, type ApmStatsResult } from './stats';

export interface ServiceDetailOptions {
  service: string;
  from: number;
  to: number;
  env?: string | null;
  version?: string | null;
  step?: number;
  apdexT?: number;
}

/** Everything the service page shows except hosts (which read spans and load on demand). */
export async function serviceDetail(ctx: Ctx, opts: ServiceDetailOptions): Promise<ApmServiceDetail | null> {
  const apdexT = opts.apdexT ?? DEFAULT_APDEX_T;
  const stats = await serviceStats(ctx, { ...opts, apdexT });
  if (!stats) return null;
  const [versions, resources, deps, issues] = await Promise.all([
    stats.inferred ? Promise.resolve([]) : serviceVersions(ctx, opts),
    stats.inferred ? Promise.resolve([]) : serviceResources(ctx, { ...opts, apdexT }),
    serviceDependencies(ctx, opts),
    stats.inferred ? Promise.resolve(null) : listIssues(ctx, { from: opts.from, to: opts.to, service: opts.service, env: opts.env, status: 'open', limit: 10 }),
  ]);
  return {
    service: opts.service,
    type: stats.type,
    inferred: stats.inferred,
    language: stats.language,
    env: opts.env ?? null,
    envs: stats.envs,
    version: opts.version ?? null,
    from: opts.from,
    to: opts.to,
    apdexT,
    totals: stats.totals,
    series: stats.series,
    versions,
    resources,
    downstream: deps.downstream,
    upstream: deps.upstream,
    errors: issues?.issues ?? [],
    lastSeen: stats.lastSeen,
  };
}

export interface ResourceDetailOptions {
  service: string;
  resource: string;
  from: number;
  to: number;
  env?: string | null;
  step?: number;
  apdexT?: number;
}

export async function resourceDetail(ctx: Ctx, opts: ResourceDetailOptions): Promise<ApmResourceDetail> {
  const apdexT = opts.apdexT ?? DEFAULT_APDEX_T;
  const stats = await resourceStats(ctx, { ...opts, apdexT });
  const [summary, samples] = await Promise.all([
    resourceSpanSummary(ctx, opts),
    resourceSamples(ctx, { ...opts, limit: SAMPLE_LIMIT, minDurationMs: sketchTopFloor(stats.sketch, SAMPLE_LIMIT * 3) }),
  ]);
  return {
    service: opts.service,
    resource: opts.resource,
    env: opts.env ?? null,
    from: opts.from,
    to: opts.to,
    apdexT,
    totals: stats.totals,
    series: stats.series,
    latency: stats.latency,
    spanSummary: summary.rows,
    sampledRequests: summary.sampledRequests,
    slowest: samples.slowest,
    errors: samples.errors,
  };
}
