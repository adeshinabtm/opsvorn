// OpenLineage ingest: turns normalized events into jobs, runs (with parent/child trees and
// synthetic parents), datasets (schemas, versions, row counts), lineage edges, column lineage and
// data-quality assertions. Events are applied one at a time, each in its own transaction, and
// deduplicated by a hash of their content so client retries are harmless.
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { DB } from '../../db/client';
import {
  dataobsAssertions,
  dataobsColumnLineage,
  dataobsDatasets,
  dataobsDatasetVersions,
  dataobsEvents,
  dataobsJobs,
  dataobsLineageEdges,
  dataobsRuns,
  dataobsSchemaChanges,
} from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { datasetPlatform, type DataRunState, type DatasetField, type LineageIngestResult } from '../../shared/dataobs';
import { errorMessage } from '../../lib/util';
import { parseOpenLineageEvent, type NormDataset, type NormEvent, type NormJob, type NormRunEvent, type RunRef } from './openlineage';
import { capJson, errorFingerprint, sha256, spanIdFor, stableStringify, traceIdFor } from './util';

const FACET_CAP = 64 * 1024;
const PAYLOAD_CAP = 64 * 1024;

const TERMINAL: Partial<Record<string, DataRunState>> = { COMPLETE: 'success', FAIL: 'failed', ABORT: 'aborted' };
const ORDER: Record<string, number> = { START: 0, RUNNING: 1, OTHER: 2, COMPLETE: 3, FAIL: 3, ABORT: 3 };

export type RunRow = typeof dataobsRuns.$inferSelect;

/** What a batch changed, for the post-ingest hooks (telemetry, monitors). */
export interface Touched {
  /** Runs (by runId) that reached a terminal state. */
  terminalRuns: Set<string>;
  jobs: Set<string>;
  /** Datasets that were written, profiled, tested or changed schema. */
  datasets: Set<string>;
  writes: Array<{ datasetId: string; at: Date; rowCount: number | null; columnMetrics?: Record<string, Record<string, number | null>> }>;
  schemaChanges: number[];
}

export const newTouched = (): Touched => ({ terminalRuns: new Set(), jobs: new Set(), datasets: new Set(), writes: [], schemaChanges: [] });

export interface IngestOutcome extends LineageIngestResult {
  touched: Touched;
}

interface Prepared {
  index: number;
  event: NormEvent;
  key: string;
  raw: unknown;
}

/**
 * Parses and applies a batch of raw OpenLineage events. Invalid events are rejected individually
 * (with a reason) without failing the batch. Does not run the post-ingest hooks: see afterIngest.
 */
export async function ingestOpenLineage(ctx: Ctx, raws: unknown[], now = Date.now()): Promise<IngestOutcome> {
  const errors: string[] = [];
  const prepared: Prepared[] = [];
  raws.forEach((raw, index) => {
    const res = parseOpenLineageEvent(raw, now);
    if (!res.ok) {
      if (errors.length < 20) errors.push(raws.length > 1 ? `events[${index}]: ${res.error}` : res.error);
      return;
    }
    prepared.push({ index, event: res.event, key: sha256(stableStringify(raw)), raw });
  });
  const rejected = raws.length - prepared.length;
  const outcome = await applyEvents(ctx, prepared);
  outcome.rejected += rejected;
  if (errors.length || outcome.errors?.length) outcome.errors = [...errors, ...(outcome.errors ?? [])].slice(0, 20);
  return outcome;
}

/** Applies already-normalized events (the dbt artifact converter produces these directly). */
export async function applyNormalized(ctx: Ctx, events: NormEvent[], keyPrefix: string): Promise<IngestOutcome> {
  return applyEvents(
    ctx,
    events.map((event, index) => ({ index, event, key: sha256(`${keyPrefix}:${index}`), raw: null })),
  );
}

async function applyEvents(ctx: Ctx, prepared: Prepared[]): Promise<IngestOutcome> {
  // Within a batch, apply in time order (and START before COMPLETE for equal times).
  prepared.sort((a, b) => {
    const ta = a.event.eventTime.getTime();
    const tb = b.event.eventTime.getTime();
    if (ta !== tb) return ta - tb;
    const oa = a.event.kind === 'run' ? (ORDER[a.event.eventType] ?? 2) : 2;
    const ob = b.event.kind === 'run' ? (ORDER[b.event.eventType] ?? 2) : 2;
    return oa - ob || a.index - b.index;
  });
  const touched = newTouched();
  const out: IngestOutcome = { accepted: 0, duplicates: 0, rejected: 0, touched };
  const errors: string[] = [];
  await ctx.mutex.run('dataobs:ingest', async () => {
    for (const p of prepared) {
      try {
        const res = await ctx.db.transaction(async (tx) => {
          const db = tx as unknown as DB;
          const ins = await db
            .insert(dataobsEvents)
            .values(eventRow(p))
            .onConflictDoNothing()
            .returning({ id: dataobsEvents.id });
          if (!ins.length) return 'duplicate' as const;
          await applyEvent(db, p.event, touched);
          return 'ok' as const;
        });
        if (res === 'duplicate') out.duplicates++;
        else out.accepted++;
      } catch (err) {
        out.rejected++;
        ctx.log.warn('dataobs: event rejected', { error: errorMessage(err) });
        if (errors.length < 20) errors.push(`events[${p.index}]: ${errorMessage(err).slice(0, 300)}`);
      }
    }
  });
  if (errors.length) out.errors = errors;
  return out;
}

function eventRow(p: Prepared): typeof dataobsEvents.$inferInsert {
  const e = p.event;
  const base = { eventKey: p.key, eventTime: e.eventTime, producer: e.producer.slice(0, 500) };
  const payload = p.raw && typeof p.raw === 'object' ? capJson(p.raw as Record<string, unknown>, PAYLOAD_CAP) : { source: 'dbt-artifacts' };
  if (e.kind === 'run') {
    return { ...base, kind: 'run', eventType: e.eventType, runId: e.runId, jobNamespace: e.job.namespace, jobName: e.job.name, integration: e.job.integration, payload };
  }
  if (e.kind === 'job') return { ...base, kind: 'job', jobNamespace: e.job.namespace, jobName: e.job.name, integration: e.job.integration, payload };
  return { ...base, kind: 'dataset', payload };
}

async function applyEvent(db: DB, e: NormEvent, touched: Touched): Promise<void> {
  if (e.kind === 'run') return applyRunEvent(db, e, touched);
  if (e.kind === 'dataset') {
    const ds = await upsertDataset(db, e.dataset);
    const changed = await applySchema(db, ds, e.dataset.fields, { diff: true, at: e.eventTime, runId: null, jobId: null, source: 'openlineage' }, touched);
    const lifecycle = e.dataset.lifecycle;
    const isWrite = e.dataset.rowCount !== null || Boolean(e.dataset.version) || (lifecycle !== null && lifecycle !== 'DROP' && lifecycle !== 'RENAME');
    if (isWrite) await recordWrite(db, ds.id, e.dataset, { at: e.eventTime, runId: null, jobId: null, schemaChanged: changed, source: 'openlineage' }, touched);
    else if (Object.keys(e.dataset.columnMetrics).length) await recordProfile(db, ds.id, e.dataset, e.eventTime, null, null);
    await recordAssertions(db, ds.id, e.dataset, { at: e.eventTime, runId: null, jobId: null, source: 'openlineage' }, touched);
    touched.datasets.add(ds.id);
    return;
  }
  // Static lineage (no run): a job definition with its inputs and outputs.
  const job = await upsertJob(db, e.job, null);
  touched.jobs.add(job.id);
  for (const [dir, list] of [
    ['input', e.inputs],
    ['output', e.outputs],
  ] as const) {
    for (const d of list) {
      const ds = await upsertDataset(db, d);
      await applySchema(db, ds, d.fields, { diff: false, at: e.eventTime, runId: null, jobId: job.id, source: 'openlineage' }, touched);
      await upsertEdge(db, job.id, ds.id, dir, null, e.eventTime);
      if (dir === 'output') await applyColumnLineage(db, ds.id, d, job.id, e.eventTime);
    }
  }
}

// ------------------------------------------------------------------------------------------ jobs

const PARENT_JOB_TYPE: Record<string, string> = { airflow: 'DAG', dbt: 'JOB', spark: 'APPLICATION', dagster: 'JOB', flink: 'APPLICATION' };

/** Creates or refreshes a job from event facets (fields edited by users are kept). */
export async function upsertJob(db: DB, j: NormJob, parentJobId: string | null): Promise<{ id: string; schedule: string | null }> {
  const J = dataobsJobs;
  const keep = (col: string) => sql`${J.manual} @> ${JSON.stringify([col])}::jsonb`;
  const [row] = await db
    .insert(J)
    .values({
      namespace: j.namespace,
      name: j.name,
      integration: j.integration,
      jobType: j.jobType,
      processingType: j.processingType,
      parentJobId,
      description: j.description,
      owner: j.owner,
      schedule: j.schedule,
      sql: j.sql,
      sourceCode: j.sourceCode,
      facets: capJson(j.facets, FACET_CAP),
      tags: j.tags,
    })
    .onConflictDoUpdate({
      target: [J.namespace, J.name],
      set: {
        integration: sql`CASE WHEN excluded.integration <> 'custom' THEN excluded.integration ELSE ${J.integration} END`,
        jobType: sql`COALESCE(NULLIF(excluded.job_type, ''), ${J.jobType})`,
        processingType: sql`COALESCE(NULLIF(excluded.processing_type, ''), ${J.processingType})`,
        parentJobId: sql`COALESCE(excluded.parent_job_id, ${J.parentJobId})`,
        description: sql`CASE WHEN ${keep('description')} THEN ${J.description} ELSE COALESCE(NULLIF(excluded.description, ''), ${J.description}) END`,
        owner: sql`CASE WHEN ${keep('owner')} THEN ${J.owner} ELSE COALESCE(NULLIF(excluded.owner, ''), ${J.owner}) END`,
        schedule: sql`CASE WHEN ${keep('schedule')} THEN ${J.schedule} ELSE COALESCE(excluded.schedule, ${J.schedule}) END`,
        tags: sql`CASE WHEN ${keep('tags')} OR jsonb_array_length(excluded.tags) = 0 THEN ${J.tags} ELSE excluded.tags END`,
        sql: sql`COALESCE(NULLIF(excluded.sql, ''), ${J.sql})`,
        sourceCode: sql`CASE WHEN excluded.source_code = '{}'::jsonb THEN ${J.sourceCode} ELSE excluded.source_code END`,
        facets: sql`${J.facets} || excluded.facets`,
        updatedAt: sql`now()`,
      },
    })
    .returning({ id: J.id, schedule: J.schedule });
  return row!;
}

/** A job known only from a parent/root facet reference. */
async function ensureJobRef(db: DB, ref: RunRef, integration: string): Promise<string> {
  const [row] = await db
    .insert(dataobsJobs)
    .values({ namespace: ref.namespace, name: ref.name, integration, jobType: PARENT_JOB_TYPE[integration] ?? '' })
    .onConflictDoUpdate({
      target: [dataobsJobs.namespace, dataobsJobs.name],
      set: { jobType: sql`COALESCE(NULLIF(${dataobsJobs.jobType}, ''), excluded.job_type)` },
    })
    .returning({ id: dataobsJobs.id });
  return row!.id;
}

/** Recomputes a job's denormalized last-run fields. */
export async function refreshJob(db: DB, jobId: string): Promise<void> {
  await db.execute(sql`
    UPDATE dataobs_jobs j SET
      last_state = l.state,
      last_run_at = l.started_at,
      last_duration_ms = l.duration_ms,
      last_success_at = (SELECT max(ended_at) FROM dataobs_runs WHERE job_id = ${jobId} AND state = 'success'),
      updated_at = now()
    FROM (
      SELECT state, started_at, duration_ms FROM dataobs_runs
      WHERE job_id = ${jobId}
      ORDER BY started_at DESC NULLS LAST, attempt DESC, created_at DESC
      LIMIT 1
    ) l
    WHERE j.id = ${jobId}`);
}

// ------------------------------------------------------------------------------------------ runs

async function getRun(db: DB, runId: string): Promise<RunRow | null> {
  const [row] = await db.select().from(dataobsRuns).where(eq(dataobsRuns.runId, runId));
  return row ?? null;
}

/** Inserts a placeholder run for a parent we have not heard from (yet); returns the stored row. */
async function ensureSyntheticRun(db: DB, runId: string, jobId: string, parentRunId: string | null, rootRunId: string, startedAt: Date): Promise<RunRow> {
  await db
    .insert(dataobsRuns)
    .values({
      runId,
      jobId,
      parentRunId,
      rootRunId,
      state: 'running',
      startedAt,
      synthetic: true,
      traceId: traceIdFor(rootRunId),
      spanId: spanIdFor(runId),
      lastEventAt: new Date(),
    })
    .onConflictDoNothing();
  return (await getRun(db, runId))!;
}

/** Resolves the parent run of an event, creating synthetic parent (and root) runs when unknown. */
async function resolveParent(db: DB, e: NormRunEvent, touched: Touched): Promise<{ run: RunRow; jobId: string } | null> {
  if (!e.parent) return null;
  const parentJobId = await ensureJobRef(db, e.parent, e.job.integration);
  const existing = await getRun(db, e.parent.runId);
  if (existing) return { run: existing, jobId: parentJobId };
  const start = e.startTime ?? e.eventTime;
  let rootRunId = e.parent.runId;
  let grandParent: string | null = null;
  if (e.root && e.root.runId !== e.parent.runId) {
    const rootJobId = await ensureJobRef(db, e.root, e.job.integration);
    const root = (await getRun(db, e.root.runId)) ?? (await ensureSyntheticRun(db, e.root.runId, rootJobId, null, e.root.runId, start));
    rootRunId = root.rootRunId;
    grandParent = root.runId;
    await db
      .update(dataobsJobs)
      .set({ parentJobId: rootJobId })
      .where(and(eq(dataobsJobs.id, parentJobId), sql`${dataobsJobs.parentJobId} IS NULL`));
    touched.jobs.add(rootJobId);
  }
  const run = await ensureSyntheticRun(db, e.parent.runId, parentJobId, grandParent, rootRunId, start);
  touched.jobs.add(parentJobId);
  return { run, jobId: parentJobId };
}

async function applyRunEvent(db: DB, e: NormRunEvent, touched: Touched): Promise<void> {
  const parent = await resolveParent(db, e, touched);
  const job = await upsertJob(db, e.job, parent?.jobId ?? null);
  touched.jobs.add(job.id);
  const terminal = TERMINAL[e.eventType];
  const existing = await getRun(db, e.runId);
  // A run that already ended keeps its first terminal state (late or repeated events only add facets).
  const wasTerminal = existing ? existing.state !== 'running' && !existing.synthetic : false;
  const state: DataRunState = wasTerminal ? (existing!.state as DataRunState) : (terminal ?? 'running');

  const inputIds: string[] = [];
  const outputIds: string[] = [];
  const meta = { at: e.eventTime, runId: e.runId, jobId: job.id, source: e.producer.includes('dbt-artifacts') ? 'dbt' : 'openlineage' };
  for (const d of e.inputs) {
    const ds = await upsertDataset(db, d);
    inputIds.push(ds.id);
    await applySchema(db, ds, d.fields, { ...meta, diff: false }, touched);
    await upsertEdge(db, job.id, ds.id, 'input', e.runId, e.eventTime);
    if (terminal && !wasTerminal) {
      if (Object.keys(d.columnMetrics).length) await recordProfile(db, ds.id, d, e.eventTime, e.runId, job.id);
      await recordAssertions(db, ds.id, d, meta, touched);
    }
  }
  for (const d of e.outputs) {
    const ds = await upsertDataset(db, d);
    outputIds.push(ds.id);
    const written = terminal === 'success' && !wasTerminal;
    const changed = await applySchema(db, ds, d.fields, { ...meta, diff: written }, touched);
    await upsertEdge(db, job.id, ds.id, 'output', e.runId, e.eventTime);
    await applyColumnLineage(db, ds.id, d, job.id, e.eventTime);
    if (written) await recordWrite(db, ds.id, d, { ...meta, schemaChanged: changed }, touched);
    if (terminal && !wasTerminal) await recordAssertions(db, ds.id, d, meta, touched);
  }
  if (terminal && !wasTerminal) {
    for (const d of e.checks ?? []) {
      const ds = await upsertDataset(db, d);
      await recordAssertions(db, ds.id, d, meta, touched);
    }
  }

  const startedAt = pickStart(existing, e);
  const endedAt = wasTerminal ? existing!.endedAt : terminal ? e.eventTime : null;
  const durationMs = startedAt && endedAt ? Math.max(0, endedAt.getTime() - startedAt.getTime()) : null;
  const rootRunId = e.root?.runId ?? parent?.run.rootRunId ?? existing?.rootRunId ?? e.runId;
  // Upstream task names (Airflow upstream_task_ids, dbt depends_on) drive the critical path.
  const facets = capJson({ ...(existing?.facets ?? {}), ...e.runFacets, ...(e.upstream.length ? { opsvorn_upstream: e.upstream } : {}) }, FACET_CAP);
  const error = e.error ?? (existing?.errorMessage ? { message: existing.errorMessage, stack: existing.errorStack } : null);
  const values = {
    jobId: job.id,
    parentRunId: e.parent?.runId ?? existing?.parentRunId ?? null,
    rootRunId,
    state,
    startedAt,
    endedAt,
    durationMs,
    nominalStart: e.nominalStart ?? existing?.nominalStart ?? null,
    nominalEnd: e.nominalEnd ?? existing?.nominalEnd ?? null,
    attempt: e.attempt ?? existing?.attempt ?? 1,
    errorMessage: error?.message ?? null,
    errorStack: error?.stack ?? null,
    errorFingerprint: error ? errorFingerprint(error.message) : null,
    producer: e.producer.slice(0, 500) || existing?.producer || '',
    facets,
    processingEngine: Object.keys(e.processingEngine).length ? e.processingEngine : (existing?.processingEngine ?? {}),
    inputs: [...new Set([...(existing?.inputs ?? []), ...inputIds])],
    outputs: [...new Set([...(existing?.outputs ?? []), ...outputIds])],
    synthetic: false,
    traceId: traceIdFor(rootRunId),
    spanId: spanIdFor(e.runId),
    eventCount: (existing?.eventCount ?? 0) + 1,
    lastEventAt: new Date(),
    updatedAt: new Date(),
  };
  if (existing) await db.update(dataobsRuns).set(values).where(eq(dataobsRuns.id, existing.id));
  else await db.insert(dataobsRuns).values({ runId: e.runId, ...values });
  if (terminal && !wasTerminal) touched.terminalRuns.add(e.runId);
  await refreshJob(db, job.id);
  if (parent) await refreshSynthetic(db, parent.run.runId, touched);
}

function pickStart(existing: RunRow | null, e: NormRunEvent): Date {
  const candidates = [existing?.startedAt, e.startTime ?? null, e.eventType === 'START' ? e.eventTime : null].filter((d): d is Date => Boolean(d));
  if (existing?.synthetic && e.eventType === 'START') return e.eventTime;
  if (candidates.length) return new Date(Math.min(...candidates.map((d) => d.getTime())));
  return e.eventTime;
}

/** Re-aggregates a synthetic parent run (and its synthetic ancestors) from its children. */
export async function refreshSynthetic(db: DB, runId: string, touched: Touched, depth = 0): Promise<void> {
  const parent = await getRun(db, runId);
  if (!parent || !parent.synthetic || depth > 3) return;
  const children = await db
    .select({
      jobId: dataobsRuns.jobId,
      state: dataobsRuns.state,
      attempt: dataobsRuns.attempt,
      startedAt: dataobsRuns.startedAt,
      endedAt: dataobsRuns.endedAt,
    })
    .from(dataobsRuns)
    .where(eq(dataobsRuns.parentRunId, runId));
  if (!children.length) return;
  const latest = new Map<string, (typeof children)[number]>();
  for (const c of children) {
    const prev = latest.get(c.jobId);
    if (!prev || c.attempt > prev.attempt || (c.attempt === prev.attempt && (c.startedAt?.getTime() ?? 0) > (prev.startedAt?.getTime() ?? 0))) latest.set(c.jobId, c);
  }
  const finals = [...latest.values()];
  const state: DataRunState = finals.some((c) => c.state === 'running')
    ? 'running'
    : finals.some((c) => c.state === 'failed')
      ? 'failed'
      : finals.some((c) => c.state === 'aborted')
        ? 'aborted'
        : 'success';
  const starts = children.map((c) => c.startedAt?.getTime()).filter((t): t is number => t !== undefined);
  const ends = children.map((c) => c.endedAt?.getTime()).filter((t): t is number => t !== undefined);
  const startedAt = starts.length ? new Date(Math.min(...starts)) : parent.startedAt;
  const endedAt = state === 'running' || !ends.length ? null : new Date(Math.max(...ends));
  const failed = finals.find((c) => c.state === 'failed');
  await db
    .update(dataobsRuns)
    .set({
      state,
      startedAt,
      endedAt,
      durationMs: startedAt && endedAt ? endedAt.getTime() - startedAt.getTime() : null,
      errorMessage: failed ? 'One or more tasks failed' : null,
      errorFingerprint: failed ? errorFingerprint('One or more tasks failed') : null,
      // The span and monitors run once the tree has been quiet for a while (see settleSyntheticRuns).
      lastEventAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(dataobsRuns.id, parent.id));
  touched.jobs.add(parent.jobId);
  await refreshJob(db, parent.jobId);
  if (parent.parentRunId) await refreshSynthetic(db, parent.parentRunId, touched, depth + 1);
}

// ------------------------------------------------------------------------------------------ datasets

export interface DatasetHead {
  id: string;
  fields: DatasetField[];
  schemaVersion: number;
}

export async function upsertDataset(db: DB, d: Pick<NormDataset, 'namespace' | 'name' | 'description' | 'owner' | 'dataSource' | 'facets' | 'tags'>): Promise<DatasetHead> {
  const D = dataobsDatasets;
  const keep = (col: string) => sql`${D.manual} @> ${JSON.stringify([col])}::jsonb`;
  const [row] = await db
    .insert(D)
    .values({
      namespace: d.namespace,
      name: d.name,
      platform: datasetPlatform(d.namespace),
      description: d.description,
      owner: d.owner,
      dataSource: d.dataSource,
      facets: capJson(d.facets, FACET_CAP),
      tags: d.tags,
    })
    .onConflictDoUpdate({
      target: [D.namespace, D.name],
      set: {
        description: sql`CASE WHEN ${keep('description')} THEN ${D.description} ELSE COALESCE(NULLIF(excluded.description, ''), ${D.description}) END`,
        owner: sql`CASE WHEN ${keep('owner')} THEN ${D.owner} ELSE COALESCE(NULLIF(excluded.owner, ''), ${D.owner}) END`,
        dataSource: sql`COALESCE(NULLIF(excluded.data_source, ''), ${D.dataSource})`,
        tags: sql`CASE WHEN ${keep('tags')} OR jsonb_array_length(excluded.tags) = 0 THEN ${D.tags} ELSE excluded.tags END`,
        facets: sql`${D.facets} || excluded.facets`,
        updatedAt: sql`now()`,
      },
    })
    .returning({ id: D.id, fields: D.fields, schemaVersion: D.schemaVersion });
  return row!;
}

const TYPE_ALIASES: Record<string, string> = {
  INT: 'INTEGER',
  INT4: 'INTEGER',
  INT32: 'INTEGER',
  INT8: 'BIGINT',
  INT64: 'BIGINT',
  LONG: 'BIGINT',
  FLOAT8: 'DOUBLE',
  'DOUBLE PRECISION': 'DOUBLE',
  FLOAT64: 'DOUBLE',
  FLOAT4: 'FLOAT',
  REAL: 'FLOAT',
  FLOAT32: 'FLOAT',
  BOOL: 'BOOLEAN',
  TEXT: 'STRING',
  VARCHAR: 'STRING',
  'CHARACTER VARYING': 'STRING',
  STRING: 'STRING',
  'TIMESTAMP WITHOUT TIME ZONE': 'TIMESTAMP',
  'TIMESTAMP WITH TIME ZONE': 'TIMESTAMPTZ',
  TIMESTAMP_NTZ: 'TIMESTAMP',
  TIMESTAMP_TZ: 'TIMESTAMPTZ',
  NUMERIC: 'DECIMAL',
};

export function normType(t: string): string {
  const s = t.trim().toUpperCase().replace(/\s+/g, ' ');
  const base = s.replace(/\(.*\)$/, '').trim();
  const alias = TYPE_ALIASES[s] ?? TYPE_ALIASES[base];
  if (alias === 'STRING') return 'STRING';
  if (alias) return s.includes('(') && alias === 'DECIMAL' ? `DECIMAL${s.slice(s.indexOf('('))}` : alias;
  return s;
}

export interface SchemaDiff {
  added: DatasetField[];
  removed: DatasetField[];
  retyped: Array<{ name: string; from: string; to: string }>;
}

export function diffSchema(before: DatasetField[], after: DatasetField[]): SchemaDiff {
  const old = new Map(before.map((f) => [f.name.toLowerCase(), f]));
  const now = new Map(after.map((f) => [f.name.toLowerCase(), f]));
  const added = after.filter((f) => !old.has(f.name.toLowerCase())).map((f) => ({ name: f.name, type: f.type }));
  const removed = before.filter((f) => !now.has(f.name.toLowerCase())).map((f) => ({ name: f.name, type: f.type }));
  const retyped: SchemaDiff['retyped'] = [];
  for (const f of after) {
    const o = old.get(f.name.toLowerCase());
    if (!o || o.type === 'UNKNOWN' || f.type === 'UNKNOWN') continue;
    if (normType(o.type) !== normType(f.type)) retyped.push({ name: f.name, from: o.type, to: f.type });
  }
  return { added, removed, retyped };
}

interface WriteMeta {
  at: Date;
  runId: string | null;
  jobId: string | null;
  source: string;
}

/**
 * Records a dataset's schema. The first schema seen is stored silently; later ones (only for
 * writes, dataset events and warehouse snapshots, never for inputs) are diffed and every change
 * is kept as a schema-history row. Returns whether the schema changed.
 */
export async function applySchema(db: DB, ds: DatasetHead, fields: DatasetField[] | null, meta: WriteMeta & { diff: boolean }, touched: Touched): Promise<boolean> {
  if (!fields || !fields.length) return false;
  if (!ds.fields.length || ds.schemaVersion === 0) {
    await db.update(dataobsDatasets).set({ fields, schemaVersion: Math.max(1, ds.schemaVersion) }).where(eq(dataobsDatasets.id, ds.id));
    ds.fields = fields;
    ds.schemaVersion = Math.max(1, ds.schemaVersion);
    return false;
  }
  if (!meta.diff) return false;
  const diff = diffSchema(ds.fields, fields);
  if (!diff.added.length && !diff.removed.length && !diff.retyped.length) {
    // Same columns; pick up new descriptions or type spellings without a version bump.
    if (JSON.stringify(ds.fields) !== JSON.stringify(fields)) await db.update(dataobsDatasets).set({ fields }).where(eq(dataobsDatasets.id, ds.id));
    return false;
  }
  const breaking = diff.removed.length > 0 || diff.retyped.length > 0;
  const toVersion = ds.schemaVersion + 1;
  const [change] = await db
    .insert(dataobsSchemaChanges)
    .values({
      datasetId: ds.id,
      at: meta.at,
      runId: meta.runId,
      jobId: meta.jobId,
      fromVersion: ds.schemaVersion,
      toVersion,
      added: diff.added,
      removed: diff.removed,
      retyped: diff.retyped,
      breaking,
      fields: fields.map((f) => ({ name: f.name, type: f.type })),
      source: meta.source,
    })
    .returning({ id: dataobsSchemaChanges.id });
  await db
    .update(dataobsDatasets)
    .set({ fields, schemaVersion: toVersion, lastSchemaChangeAt: meta.at, lastChangeBreaking: breaking })
    .where(eq(dataobsDatasets.id, ds.id));
  ds.fields = fields;
  ds.schemaVersion = toVersion;
  touched.datasets.add(ds.id);
  touched.schemaChanges.push(change!.id);
  return true;
}

/** A completed write of a dataset: a version row, and the dataset's last update, size and state. */
export async function recordWrite(
  db: DB,
  datasetId: string,
  d: Pick<NormDataset, 'rowCount' | 'bytes' | 'version' | 'lifecycle' | 'columnMetrics'>,
  meta: WriteMeta & { schemaChanged: boolean },
  touched: Touched,
): Promise<void> {
  await db.insert(dataobsDatasetVersions).values({
    datasetId,
    at: meta.at,
    runId: meta.runId,
    jobId: meta.jobId,
    version: d.version,
    rowCount: d.rowCount,
    bytes: d.bytes,
    schemaChanged: meta.schemaChanged,
    lifecycleState: d.lifecycle,
    columnMetrics: d.columnMetrics,
    source: meta.source,
  });
  await db
    .update(dataobsDatasets)
    .set({
      lastUpdatedAt: sql`GREATEST(${dataobsDatasets.lastUpdatedAt}, ${meta.at.toISOString()}::timestamptz)`,
      rowCount: d.rowCount ?? sql`${dataobsDatasets.rowCount}`,
      bytes: d.bytes ?? sql`${dataobsDatasets.bytes}`,
      lifecycleState: d.lifecycle ?? sql`${dataobsDatasets.lifecycleState}`,
      updatedAt: new Date(),
    })
    .where(eq(dataobsDatasets.id, datasetId));
  touched.datasets.add(datasetId);
  touched.writes.push({ datasetId, at: meta.at, rowCount: d.rowCount, columnMetrics: d.columnMetrics });
}

/** Column metrics observed on a read (a profile), kept for the column charts but not as a write. */
async function recordProfile(db: DB, datasetId: string, d: NormDataset, at: Date, runId: string | null, jobId: string | null): Promise<void> {
  await db.insert(dataobsDatasetVersions).values({
    datasetId,
    at,
    runId,
    jobId,
    rowCount: d.rowCount,
    bytes: d.bytes,
    columnMetrics: d.columnMetrics,
    source: 'profile',
  });
}

export async function recordAssertions(db: DB, datasetId: string, d: Pick<NormDataset, 'assertions'>, meta: WriteMeta, touched: Touched): Promise<void> {
  if (!d.assertions.length) return;
  await db.insert(dataobsAssertions).values(
    d.assertions.map((a) => ({
      datasetId,
      column: a.column,
      name: a.name,
      // A failed assertion with severity warn is a warning, as dbt reports it (dbt-ol sends success: false).
      status: a.status ?? (a.success ? 'pass' : a.severity === 'warn' || a.severity === 'warning' ? 'warn' : 'fail'),
      severity: a.severity,
      message: a.message,
      failures: a.failures,
      runId: meta.runId,
      jobId: meta.jobId,
      source: meta.source,
      at: meta.at,
    })),
  );
  touched.datasets.add(datasetId);
}

async function upsertEdge(db: DB, jobId: string, datasetId: string, direction: 'input' | 'output', runId: string | null, at: Date): Promise<void> {
  await db
    .insert(dataobsLineageEdges)
    .values({ jobId, datasetId, direction, lastRunId: runId, firstSeenAt: at, lastSeenAt: at })
    .onConflictDoUpdate({
      target: [dataobsLineageEdges.jobId, dataobsLineageEdges.datasetId, dataobsLineageEdges.direction],
      set: {
        lastSeenAt: sql`GREATEST(${dataobsLineageEdges.lastSeenAt}, excluded.last_seen_at)`,
        lastRunId: sql`COALESCE(excluded.last_run_id, ${dataobsLineageEdges.lastRunId})`,
      },
    });
}

async function applyColumnLineage(db: DB, datasetId: string, d: NormDataset, jobId: string, at: Date): Promise<void> {
  if (!d.columnLineage.length) return;
  const cache = new Map<string, string>();
  for (const col of d.columnLineage) {
    for (const input of col.inputs) {
      const key = `${input.namespace}\u0000${input.name}`;
      let inputId = cache.get(key);
      if (!inputId) {
        inputId = (await upsertDataset(db, { namespace: input.namespace, name: input.name, description: '', owner: '', dataSource: '', facets: {}, tags: [] })).id;
        cache.set(key, inputId);
      }
      await db
        .insert(dataobsColumnLineage)
        .values({ datasetId, field: col.field, inputDatasetId: inputId, inputField: input.field, transformation: input.transformation, jobId, lastSeenAt: at })
        .onConflictDoUpdate({
          target: [dataobsColumnLineage.datasetId, dataobsColumnLineage.field, dataobsColumnLineage.inputDatasetId, dataobsColumnLineage.inputField],
          set: { transformation: sql`excluded.transformation`, jobId: sql`excluded.job_id`, lastSeenAt: sql`excluded.last_seen_at` },
        });
    }
  }
}

/** Runs by runId (with their job), for the post-ingest hooks. */
export async function loadRuns(db: DB, runIds: string[]): Promise<Array<RunRow & { job: typeof dataobsJobs.$inferSelect }>> {
  if (!runIds.length) return [];
  const list = await db.select().from(dataobsRuns).innerJoin(dataobsJobs, eq(dataobsRuns.jobId, dataobsJobs.id)).where(inArray(dataobsRuns.runId, runIds));
  return list.map((r) => ({ ...r.dataobs_runs, job: r.dataobs_jobs }));
}
