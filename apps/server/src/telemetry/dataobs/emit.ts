// Emits data-job telemetry into the rest of Opsvorn: one span per run (run trees become traces, so
// pipelines show up in APM with their tasks as child spans), a log line per finished run, metrics
// (data_jobs.* and data_quality.*) and change events for failed pipelines and schema changes.
import { and, eq, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { dataobsDatasets, dataobsJobs, dataobsRuns, dataobsSchemaChanges } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { datasetShortName } from '../../shared/dataobs';
import { recordChangeEvents, type ChangeEventInput } from '../intake/changes';
import { writeLogs } from '../logs/store';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { writeSpans } from '../traces/store';
import type { LogInput, SpanInput } from '../types';
import { loadRuns, type RunRow, type Touched } from './ingest';
import { DAY, fmtDuration, serviceFor, spanIdFor, traceIdFor } from './util';

type JobRow = typeof dataobsJobs.$inferSelect;
type RunWithJob = RunRow & { job: JobRow };

const MAX_PAST_MS = 31 * DAY;

export function runSpan(r: RunWithJob, outputs: string[] = [], inputs: string[] = []): SpanInput | null {
  if (!r.startedAt || !r.endedAt) return null;
  const integration = r.job.integration || 'custom';
  const status = r.state === 'success' ? 'ok' : r.state === 'failed' || r.state === 'aborted' ? 'error' : 'unset';
  const attributes: Record<string, unknown> = {
    'data_job.run_id': r.runId,
    'data_job.name': r.job.name,
    'data_job.namespace': r.job.namespace,
    'data_job.integration': integration,
    'data_job.type': r.job.jobType || 'JOB',
    'data_job.state': r.state,
    'data_job.attempt': r.attempt,
    'opsvorn.source': 'dataobs',
  };
  if (r.synthetic) attributes['data_job.synthetic'] = true;
  if (inputs.length) attributes['data_job.inputs'] = inputs.slice(0, 50);
  if (outputs.length) attributes['data_job.outputs'] = outputs.slice(0, 50);
  if (r.nominalStart) attributes['data_job.nominal_start'] = r.nominalStart.toISOString();
  if (status === 'error' && r.errorMessage) {
    attributes['error.type'] = r.state === 'aborted' ? 'DataJobAborted' : 'DataJobFailed';
    attributes['error.message'] = r.errorMessage;
    if (r.errorStack) attributes['error.stack'] = r.errorStack;
  }
  const durationMs = Math.max(0, r.endedAt.getTime() - r.startedAt.getTime());
  return {
    traceId: r.traceId ?? traceIdFor(r.rootRunId),
    spanId: r.spanId ?? spanIdFor(r.runId),
    parentSpanId: r.parentRunId ? spanIdFor(r.parentRunId) : null,
    service: serviceFor(r.job.namespace, integration),
    name: `${integration}.${(r.job.jobType || 'job').toLowerCase()}`,
    resource: r.job.name,
    kind: 'internal',
    startUs: r.startedAt.getTime() * 1000,
    durationUs: durationMs * 1000,
    status,
    statusMessage: status === 'error' ? (r.errorMessage ?? r.state) : null,
    attributes,
    resourceAttributes: { 'service.name': serviceFor(r.job.namespace, integration), 'data_job.integration': integration },
    events: [],
    links: [],
  };
}

function runLog(r: RunWithJob): LogInput | null {
  if (!r.endedAt) return null;
  const integration = r.job.integration || 'custom';
  const status = r.state === 'failed' ? 'error' : r.state === 'aborted' ? 'warn' : 'info';
  const verb = r.state === 'success' ? 'succeeded' : r.state === 'failed' ? 'failed' : r.state === 'aborted' ? 'was aborted' : r.state;
  return {
    timestamp: r.endedAt.getTime(),
    status,
    message: `Data job ${r.job.name} ${verb} after ${fmtDuration(r.durationMs)}${r.errorMessage ? `: ${r.errorMessage.split('\n')[0]!.slice(0, 500)}` : ''}`,
    service: serviceFor(r.job.namespace, integration),
    source: integration,
    attributes: {
      data_job: { name: r.job.name, namespace: r.job.namespace, run_id: r.runId, state: r.state, attempt: r.attempt, duration_ms: r.durationMs, integration },
    },
    tags: { integration, data_job: r.job.name.slice(0, 200) },
    traceId: r.traceId ?? traceIdFor(r.rootRunId),
    spanId: r.spanId ?? spanIdFor(r.runId),
  };
}

function runMetrics(r: RunWithJob): MetricSampleInput[] {
  if (!r.endedAt) return [];
  const tags = { job: r.job.name.slice(0, 200), namespace: r.job.namespace.slice(0, 200), integration: r.job.integration || 'custom', status: r.state };
  const ts = r.endedAt.getTime();
  const out: MetricSampleInput[] = [{ name: 'data_jobs.runs', kind: 'count', timestamp: ts, value: 1, tags, unit: 'count' }];
  if (r.durationMs !== null) out.push({ name: 'data_jobs.run.duration', kind: 'gauge', timestamp: ts, value: r.durationMs / 1000, tags, unit: 'second' });
  return out;
}

/** Writes the span, log, metrics and (for failed pipelines) change event of finished runs. */
export async function emitRuns(ctx: Ctx, runIds: string[]): Promise<number> {
  if (!runIds.length) return 0;
  const runs = (await loadRuns(ctx.db, runIds)).filter((r) => r.tracedAt === null && r.state !== 'running');
  if (!runs.length) return 0;
  const datasetIds = [...new Set(runs.flatMap((r) => [...r.inputs, ...r.outputs]))];
  const names = new Map<string, string>();
  if (datasetIds.length) {
    const ds = await ctx.db
      .select({ id: dataobsDatasets.id, namespace: dataobsDatasets.namespace, name: dataobsDatasets.name })
      .from(dataobsDatasets)
      .where(inArray(dataobsDatasets.id, datasetIds.slice(0, 5000)));
    for (const d of ds) names.set(d.id, `${d.namespace}/${d.name}`);
  }
  const spans: SpanInput[] = [];
  const logs: LogInput[] = [];
  const metrics: MetricSampleInput[] = [];
  const changes: ChangeEventInput[] = [];
  for (const r of runs) {
    const s = runSpan(
      r,
      r.outputs.map((id) => names.get(id) ?? id),
      r.inputs.map((id) => names.get(id) ?? id),
    );
    if (s) spans.push(s);
    const l = runLog(r);
    if (l) logs.push(l);
    metrics.push(...runMetrics(r));
    if ((r.state === 'failed' || r.state === 'aborted') && !r.parentRunId && r.endedAt) {
      changes.push({
        timestamp: r.endedAt.getTime(),
        kind: 'custom',
        title: `Data pipeline ${r.job.name} ${r.state === 'failed' ? 'failed' : 'was aborted'}`,
        text: r.errorMessage ? `\`\`\`\n${r.errorMessage.slice(0, 2000)}\n\`\`\`` : undefined,
        service: serviceFor(r.job.namespace, r.job.integration),
        tags: { integration: r.job.integration, data_job: r.job.name.slice(0, 200) },
        source: 'dataobs',
        url: `/data-observability/runs/${r.id}`,
        alertType: 'error',
        dedupKey: `dataobs-run:${r.runId}`,
      });
    }
  }
  await settle(ctx, 'spans', () => writeSpans(ctx, spans));
  await settle(ctx, 'logs', () => writeLogs(ctx, logs));
  await settle(ctx, 'metrics', () => ingestMetrics(ctx, metrics, { maxPastMs: MAX_PAST_MS }));
  await settle(ctx, 'change events', () => recordChangeEvents(ctx, changes));
  await ctx.db
    .update(dataobsRuns)
    .set({ tracedAt: new Date() })
    .where(
      inArray(
        dataobsRuns.id,
        runs.map((r) => r.id),
      ),
    );
  return runs.length;
}

async function settle(ctx: Ctx, what: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    ctx.log.warn(`dataobs: writing ${what} failed`, { error: errorMessage(err) });
  }
}

/** data_quality.row_count for written datasets and change events for schema changes. */
export async function emitDatasetTelemetry(ctx: Ctx, touched: Touched): Promise<void> {
  const ids = [...new Set(touched.writes.map((w) => w.datasetId))];
  const metrics: MetricSampleInput[] = [];
  if (ids.length) {
    const ds = await ctx.db.select().from(dataobsDatasets).where(inArray(dataobsDatasets.id, ids));
    const byId = new Map(ds.map((d) => [d.id, d]));
    for (const w of touched.writes) {
      const d = byId.get(w.datasetId);
      if (!d) continue;
      const tags = { dataset: d.name.slice(0, 200), namespace: d.namespace.slice(0, 200), platform: d.platform };
      if (w.rowCount !== null) metrics.push({ name: 'data_quality.row_count', kind: 'gauge', timestamp: w.at.getTime(), value: w.rowCount, tags, unit: 'count' });
      for (const [column, m] of Object.entries(w.columnMetrics ?? {}).slice(0, 200)) {
        const rate = nullRate(m, w.rowCount);
        if (rate !== null) metrics.push({ name: 'data_quality.null_rate', kind: 'gauge', timestamp: w.at.getTime(), value: rate, tags: { ...tags, column: column.slice(0, 200) }, unit: 'percent' });
      }
    }
  }
  if (metrics.length) await settle(ctx, 'metrics', () => ingestMetrics(ctx, metrics, { maxPastMs: MAX_PAST_MS }));
  if (touched.schemaChanges.length) {
    const changes = await ctx.db
      .select({ c: dataobsSchemaChanges, d: { name: dataobsDatasets.name, namespace: dataobsDatasets.namespace, platform: dataobsDatasets.platform } })
      .from(dataobsSchemaChanges)
      .innerJoin(dataobsDatasets, eq(dataobsSchemaChanges.datasetId, dataobsDatasets.id))
      .where(inArray(dataobsSchemaChanges.id, touched.schemaChanges));
    await settle(ctx, 'change events', () =>
      recordChangeEvents(
        ctx,
        changes.map(({ c, d }) => ({
          timestamp: c.at.getTime(),
          kind: 'custom' as const,
          title: `${c.breaking ? 'Breaking schema change' : 'Schema change'} on ${datasetShortName(d.name)}`,
          text: schemaChangeText(c),
          tags: { dataset: d.name.slice(0, 200), platform: d.platform },
          source: 'dataobs',
          url: `/data-observability/datasets/${c.datasetId}`,
          alertType: c.breaking ? ('warning' as const) : ('info' as const),
          dedupKey: `dataobs-schema:${c.id}`,
        })),
      ),
    );
  }
}

/** Share of NULL values (percent) from OpenLineage column metrics, when it can be computed. */
export function nullRate(m: Record<string, number | null>, rowCount: number | null): number | null {
  const nulls = m.nullCount;
  const total = m.count ?? rowCount;
  if (nulls === null || nulls === undefined || total === null || total === undefined || total <= 0) return null;
  return Math.min(100, Math.max(0, (nulls / total) * 100));
}

export function schemaChangeText(c: { added: Array<{ name: string; type: string }>; removed: Array<{ name: string; type: string }>; retyped: Array<{ name: string; from: string; to: string }> }): string {
  const parts: string[] = [];
  if (c.removed.length) parts.push(`Removed: ${c.removed.map((f) => `\`${f.name}\` ${f.type}`).join(', ')}`);
  if (c.retyped.length) parts.push(`Retyped: ${c.retyped.map((f) => `\`${f.name}\` ${f.from} → ${f.to}`).join(', ')}`);
  if (c.added.length) parts.push(`Added: ${c.added.map((f) => `\`${f.name}\` ${f.type}`).join(', ')}`);
  return parts.join('\n');
}

/** data_quality.freshness_seconds for every dataset that has been written (periodic). */
export async function emitFreshness(ctx: Ctx, now = Date.now()): Promise<number> {
  const list = await ctx.db
    .select({ name: dataobsDatasets.name, namespace: dataobsDatasets.namespace, platform: dataobsDatasets.platform, at: dataobsDatasets.lastUpdatedAt })
    .from(dataobsDatasets)
    .where(isNotNull(dataobsDatasets.lastUpdatedAt))
    .limit(5000);
  const metrics: MetricSampleInput[] = list.map((d) => ({
    name: 'data_quality.freshness_seconds',
    kind: 'gauge',
    timestamp: now,
    value: Math.max(0, (now - d.at!.getTime()) / 1000),
    tags: { dataset: d.name.slice(0, 200), namespace: d.namespace.slice(0, 200), platform: d.platform },
    unit: 'second',
  }));
  if (metrics.length) await settle(ctx, 'metrics', () => ingestMetrics(ctx, metrics));
  return metrics.length;
}

/**
 * Synthetic parent runs (pipelines whose own events never arrived) are finished once all their
 * children ended and nothing happened for `quietMs`. Returns the runIds that were finalized.
 */
export async function settleSyntheticRuns(ctx: Ctx, now = Date.now(), quietMs = 5 * 60_000): Promise<string[]> {
  const list = await ctx.db
    .select({ runId: dataobsRuns.runId })
    .from(dataobsRuns)
    .where(
      and(
        eq(dataobsRuns.synthetic, true),
        isNull(dataobsRuns.tracedAt),
        sql`${dataobsRuns.state} <> 'running'`,
        lt(dataobsRuns.lastEventAt, new Date(now - quietMs)),
      ),
    )
    .limit(500);
  const ids = list.map((r) => r.runId);
  if (ids.length) await emitRuns(ctx, ids);
  return ids;
}
