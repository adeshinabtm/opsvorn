// Per-instance pipelines state: the compiled configuration (reloaded every 15 seconds, or right
// away after an API change), processor memory, counters and live destinations.
import type { Ctx } from '../../engine/context';
import { emptyConfig, loadPipelinesConfig, type PipelinesConfig } from './config';
import { DestinationManager } from './destinations/manager';
import { errorText } from './destinations/queue';
import { FindingsAccumulator } from './findings';
import { GeneratedMetrics } from './genmetrics';
import { newProcessorState, type ProcessorState, pruneProcessorState } from './processors';
import { QuotaTracker } from './quotas';
import { PipelineStats } from './stats';

const TTL_MS = 15_000;
const RETRY_MS = 5_000;
const WARN_EVERY_MS = 60_000;

export interface PipelinesState {
  config: PipelinesConfig;
  loaded: boolean;
  loadedAt: number;
  failedAt: number;
  warnedAt: number;
  loading: Promise<PipelinesConfig> | null;
  /** Set by API changes: the next read waits for a reload. */
  dirty: boolean;
  /** Bumped by every API change so a load that started before it is not taken as fresh. */
  generation: number;
  processors: ProcessorState;
  stats: PipelineStats;
  quotas: QuotaTracker;
  destinations: DestinationManager;
  metrics: GeneratedMetrics;
  findings: FindingsAccumulator;
  closed: boolean;
}

const states = new WeakMap<Ctx, PipelinesState>();

export function pipelinesState(ctx: Ctx): PipelinesState {
  let s = states.get(ctx);
  if (!s) {
    s = {
      config: emptyConfig(),
      loaded: false,
      loadedAt: 0,
      failedAt: 0,
      warnedAt: 0,
      loading: null,
      dirty: false,
      generation: 0,
      processors: newProcessorState(),
      stats: new PipelineStats(),
      quotas: new QuotaTracker(),
      destinations: new DestinationManager(ctx),
      metrics: new GeneratedMetrics(),
      findings: new FindingsAccumulator(),
      closed: false,
    };
    states.set(ctx, s);
  }
  return s;
}

/** Whether the state exists (without creating it). */
export const hasPipelinesState = (ctx: Ctx) => states.has(ctx);

function load(ctx: Ctx, s: PipelinesState): Promise<PipelinesConfig> {
  if (s.loading) return s.loading;
  const generation = s.generation;
  s.loading = loadPipelinesConfig(ctx)
    .then((cfg) => {
      if (s.closed) return cfg;
      s.config = cfg;
      s.loaded = true;
      s.loadedAt = Date.now();
      s.failedAt = 0;
      if (s.generation === generation) s.dirty = false;
      s.destinations.sync(cfg.destinations);
      pruneProcessorState(s.processors, cfg.processorKeys);
      s.quotas.configure(cfg.quotas);
      return cfg;
    })
    .catch((err) => {
      s.failedAt = Date.now();
      s.stats.error('config');
      if (s.failedAt - s.warnedAt > WARN_EVERY_MS) {
        s.warnedAt = s.failedAt;
        ctx.log.warn(`pipelines: could not load the configuration, keeping the previous one: ${errorText(err)}`);
      }
      return s.config;
    })
    .finally(() => {
      s.loading = null;
    });
  return s.loading;
}

/**
 * The compiled configuration. Stale-while-revalidate: a config older than 15 seconds is returned
 * while a reload runs, except on the first call and after an API change, which wait for it.
 */
export async function getPipelinesConfig(ctx: Ctx, now = Date.now()): Promise<PipelinesConfig> {
  const s = pipelinesState(ctx);
  if (s.closed) return s.config;
  if (!s.loaded || s.dirty) {
    // After a failure, retry at most every 5 seconds (the previous config keeps applying).
    if (s.failedAt && now - s.failedAt < RETRY_MS) return s.config;
    const cfg = await load(ctx, s);
    // A change made while that load ran: load again so the caller sees it.
    if (s.dirty && !s.failedAt) return load(ctx, s);
    return cfg;
  }
  if (now - s.loadedAt > TTL_MS && !(s.failedAt && now - s.failedAt < RETRY_MS)) void load(ctx, s);
  return s.config;
}

/** After closePipelines, when the engine starts again in the same process: new destinations, fresh config. */
export function reopenPipelines(ctx: Ctx): void {
  const s = states.get(ctx);
  if (!s?.closed) return;
  s.closed = false;
  s.destinations = new DestinationManager(ctx);
  s.dirty = true;
  s.generation++;
}

/** Called after every API change: the next ingest (on this node) uses the new configuration. */
export function invalidatePipelinesConfig(ctx: Ctx): void {
  const s = pipelinesState(ctx);
  s.dirty = true;
  s.generation++;
  s.failedAt = 0;
}
