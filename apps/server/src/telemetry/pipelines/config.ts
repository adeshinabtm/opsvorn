// Loads and compiles the pipelines configuration: ingest pipelines, scanner rules and quotas per
// signal, plus the destination rows. Items that do not compile are skipped (and reported) so one
// bad rule never stops ingestion.
import { asc, eq } from 'drizzle-orm';
import { ingestPipelines, ingestQuotas, pipelineDestinations, sdsRules } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { PipelineSignal } from '../../shared/pipelines';
import type { WorkingLog } from '../logs/processors';
import type { DestinationRow } from './destinations/manager';
import { adapterFor, type SpanWork } from './fields';
import { type CompiledPipeline, compilePipeline, processorStateKey } from './processors';
import { type CompiledQuota, compileQuota, type QuotaDef, type QuotaNotice } from './quotas';
import { type CompiledSdsRule, compileSdsRule } from './sds';

export interface SignalConfig<E> {
  pipelines: CompiledPipeline<E>[];
  rules: CompiledSdsRule[];
  quotas: CompiledQuota<E>[];
}

export interface ConfigIssue {
  kind: 'pipeline' | 'rule' | 'quota' | 'destination';
  id: string;
  name: string;
  message: string;
}

export interface PipelinesConfig {
  logs: SignalConfig<WorkingLog>;
  spans: SignalConfig<SpanWork>;
  destinations: DestinationRow[];
  quotas: Array<QuotaNotice & { id: string }>;
  /** processorStateKey of every loaded processor (dedupe/throttle state of the others is dropped). */
  processorKeys: Set<string>;
  issues: ConfigIssue[];
}

export const emptySignalConfig = <E>(): SignalConfig<E> => ({ pipelines: [], rules: [], quotas: [] });

export const emptyConfig = (): PipelinesConfig => ({
  logs: emptySignalConfig(),
  spans: emptySignalConfig(),
  destinations: [],
  quotas: [],
  processorKeys: new Set(),
  issues: [],
});

/** Whether anything is configured for a signal (otherwise ingestion skips the pipelines stage). */
export function activeFor(cfg: PipelinesConfig, signal: PipelineSignal): boolean {
  const s = cfg[signal] as SignalConfig<unknown>;
  return s.pipelines.length > 0 || s.rules.length > 0 || s.quotas.length > 0 || cfg.destinations.some((d) => d.signal === signal);
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function loadPipelinesConfig(ctx: Ctx): Promise<PipelinesConfig> {
  const pipelines = await ctx.db.select().from(ingestPipelines).where(eq(ingestPipelines.enabled, true)).orderBy(asc(ingestPipelines.position), asc(ingestPipelines.createdAt));
  const rules = await ctx.db.select().from(sdsRules).where(eq(sdsRules.enabled, true)).orderBy(asc(sdsRules.position), asc(sdsRules.createdAt));
  const quotas = await ctx.db.select().from(ingestQuotas).where(eq(ingestQuotas.enabled, true)).orderBy(asc(ingestQuotas.createdAt));
  const destinations = await ctx.db.select().from(pipelineDestinations).where(eq(pipelineDestinations.enabled, true)).orderBy(asc(pipelineDestinations.createdAt));
  return compileConfig(ctx.secret, { pipelines, rules, quotas, destinations });
}

export interface ConfigRows {
  pipelines: Array<typeof ingestPipelines.$inferSelect>;
  rules: Array<typeof sdsRules.$inferSelect>;
  quotas: Array<typeof ingestQuotas.$inferSelect>;
  destinations: DestinationRow[];
}

export function compileConfig(secret: string, rows: ConfigRows): PipelinesConfig {
  const cfg = emptyConfig();
  const logs = adapterFor('logs');
  const spans = adapterFor('spans');

  for (const p of rows.pipelines) {
    try {
      if (p.signal === 'logs') cfg.logs.pipelines.push(compilePipeline(p, logs));
      else if (p.signal === 'spans') cfg.spans.pipelines.push(compilePipeline(p, spans));
      else throw new Error(`Unknown signal "${p.signal}"`);
      for (const proc of p.processors) cfg.processorKeys.add(processorStateKey(p.id, String(proc.id)));
    } catch (err) {
      cfg.issues.push({ kind: 'pipeline', id: p.id, name: p.name, message: message(err) });
    }
  }

  for (const r of rows.rules) {
    try {
      // Stored patterns were checked when saved; trusting them skips the (slow) safety probe.
      const rule = compileSdsRule(r, secret, { trusted: true });
      if (rule.signals.has('logs')) cfg.logs.rules.push(rule);
      if (rule.signals.has('spans')) cfg.spans.rules.push(rule);
    } catch (err) {
      cfg.issues.push({ kind: 'rule', id: r.id, name: r.name, message: message(err) });
    }
  }

  for (const q of rows.quotas) {
    const def: QuotaDef = q;
    try {
      if (q.signal === 'logs') cfg.logs.quotas.push(compileQuota(def, logs));
      else if (q.signal === 'spans') cfg.spans.quotas.push(compileQuota(def, spans));
      else throw new Error(`Unknown signal "${q.signal}"`);
      cfg.quotas.push({
        id: q.id,
        name: q.name,
        signal: q.signal,
        groupBy: q.groupBy,
        unit: q.unit,
        dailyLimit: q.dailyLimit,
        warnPercent: q.warnPercent,
        action: q.action,
        samplePercent: q.samplePercent,
        channelIds: q.channelIds,
        serviceId: q.serviceId,
      });
    } catch (err) {
      cfg.issues.push({ kind: 'quota', id: q.id, name: q.name, message: message(err) });
    }
  }

  cfg.destinations = rows.destinations;
  return cfg;
}
