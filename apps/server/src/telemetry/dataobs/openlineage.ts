// OpenLineage event parsing: validates the envelope of RunEvents, DatasetEvents and JobEvents
// (spec 2-0-x) and normalizes the facets Opsvorn uses into plain structures for the ingest.
import { z } from 'zod';
import type { DatasetField } from '../../shared/dataobs';
import { asNumber, asRecord, asString, inferIntegration, normalizeCron, toDate } from './util';

export const OL_EVENT_TYPES = ['START', 'RUNNING', 'COMPLETE', 'ABORT', 'FAIL', 'OTHER'] as const;
export type OlEventType = (typeof OL_EVENT_TYPES)[number];

const zName = z.string().trim().min(1).max(1000);
const zFacets = z.record(z.string(), z.unknown()).optional();
const zDataset = z.looseObject({
  namespace: zName,
  name: zName,
  facets: zFacets,
  inputFacets: zFacets,
  outputFacets: zFacets,
});
const zJob = z.looseObject({ namespace: zName, name: zName, facets: zFacets });
const zEventTime = z.union([z.string().min(1), z.number()]);

const zRunEvent = z.looseObject({
  eventType: z
    .string()
    .transform((s) => s.toUpperCase())
    .pipe(z.enum(OL_EVENT_TYPES))
    .optional(),
  eventTime: zEventTime,
  run: z.looseObject({ runId: z.string().trim().min(1).max(200), facets: zFacets }),
  job: zJob,
  inputs: z.array(zDataset).max(5000).optional(),
  outputs: z.array(zDataset).max(5000).optional(),
  producer: z.string().max(2000).optional(),
  schemaURL: z.string().max(2000).optional(),
});
const zDatasetEvent = z.looseObject({
  eventTime: zEventTime,
  dataset: zDataset,
  producer: z.string().max(2000).optional(),
});
const zJobEvent = z.looseObject({
  eventTime: zEventTime,
  job: zJob,
  inputs: z.array(zDataset).max(5000).optional(),
  outputs: z.array(zDataset).max(5000).optional(),
  producer: z.string().max(2000).optional(),
});

export interface NormAssertion {
  name: string;
  success: boolean;
  column: string | null;
  severity: string;
  message: string;
  failures: number | null;
  status?: 'pass' | 'fail' | 'warn' | 'error' | 'skipped';
}

export interface NormColumnLineage {
  field: string;
  inputs: Array<{ namespace: string; name: string; field: string; transformation: string }>;
}

export interface NormDataset {
  namespace: string;
  name: string;
  fields: DatasetField[] | null;
  description: string;
  owner: string;
  dataSource: string;
  version: string | null;
  lifecycle: string | null;
  rowCount: number | null;
  bytes: number | null;
  columnMetrics: Record<string, Record<string, number | null>>;
  assertions: NormAssertion[];
  columnLineage: NormColumnLineage[];
  facets: Record<string, unknown>;
  tags: string[];
}

export interface NormJob {
  namespace: string;
  name: string;
  integration: string;
  jobType: string;
  processingType: string;
  description: string;
  owner: string;
  sql: string;
  sourceCode: Record<string, string>;
  schedule: string | null;
  tags: string[];
  facets: Record<string, unknown>;
}

export interface RunRef {
  runId: string;
  namespace: string;
  name: string;
}

export interface NormRunEvent {
  kind: 'run';
  eventType: OlEventType;
  eventTime: Date;
  /** Explicit start (dbt artifacts carry both times on one record). */
  startTime?: Date | null;
  producer: string;
  runId: string;
  job: NormJob;
  parent: RunRef | null;
  root: RunRef | null;
  nominalStart: Date | null;
  nominalEnd: Date | null;
  error: { message: string; stack: string | null } | null;
  attempt: number | null;
  /** Airflow upstream task ids (for the critical path). */
  upstream: string[];
  runFacets: Record<string, unknown>;
  processingEngine: Record<string, string>;
  inputs: NormDataset[];
  outputs: NormDataset[];
  /** Datasets checked (not read) by the run, e.g. dbt tests: assertions without a lineage edge. */
  checks?: NormDataset[];
}

export interface NormDatasetEvent {
  kind: 'dataset';
  eventTime: Date;
  producer: string;
  dataset: NormDataset;
}

export interface NormJobEvent {
  kind: 'job';
  eventTime: Date;
  producer: string;
  job: NormJob;
  inputs: NormDataset[];
  outputs: NormDataset[];
}

export type NormEvent = NormRunEvent | NormDatasetEvent | NormJobEvent;

export type ParseResult = { ok: true; event: NormEvent } | { ok: false; error: string };

/** Classifies and normalizes one OpenLineage event. */
export function parseOpenLineageEvent(raw: unknown, now = Date.now()): ParseResult {
  const obj = asRecord(raw);
  if (!Object.keys(obj).length) return { ok: false, error: 'event must be a JSON object' };
  try {
    if (obj.run !== undefined) {
      const res = zRunEvent.safeParse(obj);
      if (!res.success) return { ok: false, error: `invalid RunEvent: ${issueText(res.error)}` };
      const e = res.data;
      const eventTime = checkTime(e.eventTime, now);
      if (typeof eventTime === 'string') return { ok: false, error: eventTime };
      const producer = e.producer ?? '';
      const job = normJob(e.job, producer);
      const runFacets = asRecord(e.run.facets);
      const parentFacet = asRecord(runFacets.parent);
      const parent = runRef(parentFacet);
      const root = runRef(asRecord(parentFacet.root)) ?? null;
      const nominal = asRecord(runFacets.nominalTime);
      const errFacet = asRecord(runFacets.errorMessage);
      const airflow = asRecord(runFacets.airflow);
      const ti = asRecord(airflow.taskInstance);
      const attempt = asNumber(ti.try_number) ?? asNumber(asRecord(runFacets.airflow_runArgs).try_number);
      const engine = asRecord(runFacets.processing_engine);
      const errMessage = asString(errFacet.message).trim();
      return {
        ok: true,
        event: {
          kind: 'run',
          eventType: e.eventType ?? 'OTHER',
          eventTime,
          producer,
          runId: e.run.runId,
          job: { ...job, ...airflowJobInfo(runFacets, job) },
          parent: parent && parent.runId !== e.run.runId ? parent : null,
          root: root && root.runId !== e.run.runId ? root : null,
          nominalStart: toDate(nominal.nominalStartTime),
          nominalEnd: toDate(nominal.nominalEndTime),
          error: errMessage ? { message: errMessage.slice(0, 4000), stack: asString(errFacet.stackTrace).slice(0, 16_000) || null } : null,
          attempt: attempt && attempt > 0 ? Math.min(1000, Math.trunc(attempt)) : null,
          upstream: upstreamTasks(asRecord(airflow.task)),
          runFacets,
          processingEngine: Object.fromEntries(
            Object.entries(engine)
              .filter(([k, v]) => !k.startsWith('_') && typeof v === 'string')
              .map(([k, v]) => [k, String(v).slice(0, 200)]),
          ),
          inputs: (e.inputs ?? []).map((d) => normDataset(d, 'input')),
          outputs: (e.outputs ?? []).map((d) => normDataset(d, 'output')),
        },
      };
    }
    if (obj.dataset !== undefined) {
      const res = zDatasetEvent.safeParse(obj);
      if (!res.success) return { ok: false, error: `invalid DatasetEvent: ${issueText(res.error)}` };
      const eventTime = checkTime(res.data.eventTime, now);
      if (typeof eventTime === 'string') return { ok: false, error: eventTime };
      return { ok: true, event: { kind: 'dataset', eventTime, producer: res.data.producer ?? '', dataset: normDataset(res.data.dataset, 'output') } };
    }
    if (obj.job !== undefined) {
      const res = zJobEvent.safeParse(obj);
      if (!res.success) return { ok: false, error: `invalid JobEvent: ${issueText(res.error)}` };
      const eventTime = checkTime(res.data.eventTime, now);
      if (typeof eventTime === 'string') return { ok: false, error: eventTime };
      const producer = res.data.producer ?? '';
      return {
        ok: true,
        event: {
          kind: 'job',
          eventTime,
          producer,
          job: normJob(res.data.job, producer),
          inputs: (res.data.inputs ?? []).map((d) => normDataset(d, 'input')),
          outputs: (res.data.outputs ?? []).map((d) => normDataset(d, 'output')),
        },
      };
    }
    return { ok: false, error: 'not an OpenLineage event (expected "run", "dataset" or "job")' };
  } catch (err) {
    return { ok: false, error: `invalid event: ${(err as Error).message}` };
  }
}

function issueText(err: z.ZodError): string {
  const first = err.issues[0];
  if (!first) return 'invalid';
  const path = first.path.join('.');
  return path ? `${path}: ${first.message}` : first.message;
}

/** Event times may lag (backfills, retries) by up to 30 days and lead by at most 10 minutes. */
function checkTime(v: string | number, now: number): Date | string {
  const d = toDate(v);
  if (!d) return 'eventTime is not a valid timestamp';
  if (d.getTime() > now + 10 * 60_000) return 'eventTime is too far in the future';
  if (d.getTime() < now - 30 * 86_400_000) return 'eventTime is older than 30 days';
  return d;
}

function runRef(facet: Record<string, unknown>): RunRef | null {
  const run = asRecord(facet.run);
  const job = asRecord(facet.job);
  const runId = asString(run.runId).trim();
  const name = asString(job.name).trim();
  if (!runId || !name) return null;
  return { runId: runId.slice(0, 200), namespace: (asString(job.namespace).trim() || 'default').slice(0, 1000), name: name.slice(0, 1000) };
}

function owners(facet: unknown): string {
  const list = asRecord(facet).owners;
  if (!Array.isArray(list)) return '';
  return list
    .map((o) => asString(asRecord(o).name).trim())
    .filter(Boolean)
    .slice(0, 5)
    .join(', ')
    .slice(0, 300);
}

function tagList(facet: unknown): string[] {
  const list = asRecord(facet).tags;
  if (!Array.isArray(list)) return [];
  return list
    .map((t) => {
      if (typeof t === 'string') return t;
      const r = asRecord(t);
      const key = asString(r.key).trim();
      const value = asString(r.value).trim();
      return key && value && value !== 'true' ? `${key}:${value}` : key;
    })
    .filter(Boolean)
    .slice(0, 30)
    .map((t) => t.slice(0, 100));
}

function normJob(job: { namespace: string; name: string; facets?: Record<string, unknown> }, producer: string): NormJob {
  const facets = asRecord(job.facets);
  const jt = asRecord(facets.jobType);
  const sqlFacet = asRecord(facets.sql);
  const src = asRecord(facets.sourceCode);
  const loc = asRecord(facets.sourceCodeLocation);
  const sourceCode: Record<string, string> = {};
  if (asString(src.sourceCode)) {
    sourceCode.language = asString(src.language).slice(0, 50);
    sourceCode.code = asString(src.sourceCode).slice(0, 50_000);
  }
  for (const k of ['url', 'repoUrl', 'path', 'version', 'branch', 'tag'] as const) {
    if (asString(loc[k])) sourceCode[k] = asString(loc[k]).slice(0, 500);
  }
  return {
    namespace: job.namespace,
    name: job.name,
    integration: inferIntegration(producer, asString(jt.integration)),
    jobType: asString(jt.jobType).toUpperCase().slice(0, 40),
    processingType: asString(jt.processingType).toUpperCase().slice(0, 20),
    description: asString(asRecord(facets.documentation).description).slice(0, 4000),
    owner: owners(facets.ownership),
    sql: asString(sqlFacet.query).slice(0, 100_000),
    sourceCode,
    schedule: null,
    tags: tagList(facets.tags),
    facets,
  };
}

/** Airflow DAG metadata (schedule, owner, tags, description) from the airflow run facets. */
function airflowJobInfo(runFacets: Record<string, unknown>, job: NormJob): Partial<NormJob> {
  const dag = asRecord(asRecord(runFacets.airflowDagRun).dag);
  const taskDag = asRecord(asRecord(runFacets.airflow).dag);
  const isDag = Object.keys(dag).length > 0;
  const isTask = !isDag && (Object.keys(asRecord(runFacets.airflow)).length > 0 || (job.integration === 'airflow' && Object.keys(asRecord(runFacets.parent)).length > 0));
  const source = isDag ? dag : taskDag;
  if (!Object.keys(source).length) return isTask && !job.jobType ? { jobType: 'TASK' } : {};
  const timetable = asRecord(source.timetable);
  const schedule =
    normalizeCron(source.schedule_interval) ??
    normalizeCron(source.timetable_summary) ??
    normalizeCron(timetable.summary) ??
    normalizeCron(asRecord(timetable.__var).expression) ??
    normalizeCron(timetable.expression);
  const out: Partial<NormJob> = {};
  // Task events carry the DAG's schedule too, but only the DAG job follows it.
  if (isDag && schedule) out.schedule = schedule;
  if (isDag && !job.owner && asString(source.owner)) out.owner = asString(source.owner).slice(0, 300);
  if (isDag && !job.description && asString(source.description)) out.description = asString(source.description).slice(0, 4000);
  if (isDag && !job.tags.length) {
    const tags = parseListish(source.tags);
    if (tags.length) out.tags = tags.slice(0, 30);
  }
  if (!job.jobType) out.jobType = isDag ? 'DAG' : 'TASK';
  return out;
}

/** Airflow sends lists either as JSON arrays or as their Python repr ("['a', 'b']"). */
function parseListish(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => asString(x).trim()).filter(Boolean);
  const s = asString(v).trim();
  if (!s) return [];
  return s
    .replace(/^[[{(]|[\]})]$/g, '')
    .split(',')
    .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

function upstreamTasks(task: Record<string, unknown>): string[] {
  return parseListish(task.upstream_task_ids).slice(0, 200);
}

function fieldsOf(schema: unknown): DatasetField[] | null {
  const list = asRecord(schema).fields;
  if (!Array.isArray(list)) return null;
  const out: DatasetField[] = [];
  for (const f of list.slice(0, 2000)) {
    const r = asRecord(f);
    const name = asString(r.name).trim();
    if (!name) continue;
    const field: DatasetField = { name: name.slice(0, 300), type: asString(r.type).trim().toUpperCase().slice(0, 100) || 'UNKNOWN' };
    const desc = asString(r.description).trim();
    if (desc) field.description = desc.slice(0, 500);
    out.push(field);
  }
  return out;
}

function columnMetrics(facet: Record<string, unknown>): Record<string, Record<string, number | null>> {
  const cm = asRecord(facet.columnMetrics);
  const out: Record<string, Record<string, number | null>> = {};
  for (const [col, raw] of Object.entries(cm).slice(0, 500)) {
    const r = asRecord(raw);
    const m: Record<string, number | null> = {};
    for (const k of ['nullCount', 'distinctCount', 'sum', 'count', 'min', 'max']) {
      const v = asNumber(r[k]);
      if (v !== null) m[k] = v;
    }
    if (Object.keys(m).length) out[col.slice(0, 300)] = m;
  }
  return out;
}

function assertionsOf(facet: Record<string, unknown>): NormAssertion[] {
  const list = facet.assertions;
  if (!Array.isArray(list)) return [];
  return list.slice(0, 1000).flatMap((a) => {
    const r = asRecord(a);
    const name = asString(r.assertion).trim() || asString(r.name).trim();
    if (!name) return [];
    const success = r.success === true || r.success === 'true';
    return [
      {
        name: name.slice(0, 300),
        success,
        column: asString(r.column).trim().slice(0, 300) || null,
        severity: asString(r.severity).trim().toLowerCase().slice(0, 20) || 'error',
        message: asString(r.message ?? r.description).slice(0, 2000),
        failures: asNumber(r.failures),
      },
    ];
  });
}

function columnLineageOf(facet: Record<string, unknown>): NormColumnLineage[] {
  const fields = asRecord(facet.fields);
  const out: NormColumnLineage[] = [];
  for (const [field, raw] of Object.entries(fields).slice(0, 2000)) {
    const r = asRecord(raw);
    const inputs = Array.isArray(r.inputFields) ? r.inputFields : [];
    const legacy = asString(r.transformationType) || asString(r.transformationDescription);
    const list = inputs.slice(0, 200).flatMap((i) => {
      const x = asRecord(i);
      const namespace = asString(x.namespace).trim();
      const name = asString(x.name).trim();
      const f = asString(x.field).trim();
      if (!namespace || !name || !f) return [];
      const t = Array.isArray(x.transformations) ? asRecord(x.transformations[0]) : {};
      const transformation = [asString(t.type), asString(t.subtype)].filter(Boolean).join('/') || legacy;
      return [{ namespace, name, field: f.slice(0, 300), transformation: transformation.toUpperCase().slice(0, 100) }];
    });
    if (list.length) out.push({ field: field.slice(0, 300), inputs: list });
  }
  return out;
}

export function normDataset(
  d: { namespace: string; name: string; facets?: Record<string, unknown>; inputFacets?: Record<string, unknown>; outputFacets?: Record<string, unknown> },
  role: 'input' | 'output',
): NormDataset {
  const facets = asRecord(d.facets);
  const io = asRecord(role === 'input' ? d.inputFacets : d.outputFacets);
  const stats = asRecord(io.outputStatistics ?? io.inputStatistics);
  const dq = asRecord(io.dataQualityMetrics ?? facets.dataQualityMetrics);
  const dqa = asRecord(io.dataQualityAssertions ?? facets.dataQualityAssertions);
  const lifecycle = asString(asRecord(facets.lifecycleStateChange).lifecycleStateChange).toUpperCase();
  const ds = asRecord(facets.dataSource);
  return {
    namespace: d.namespace,
    name: d.name,
    fields: fieldsOf(facets.schema),
    description: asString(asRecord(facets.documentation).description).slice(0, 4000),
    owner: owners(facets.ownership),
    dataSource: (asString(ds.uri) || asString(ds.name)).slice(0, 500),
    version: asString(asRecord(facets.version).datasetVersion).slice(0, 200) || null,
    lifecycle: lifecycle ? lifecycle.slice(0, 20) : null,
    rowCount: asNumber(stats.rowCount) ?? asNumber(dq.rowCount),
    bytes: asNumber(stats.size) ?? asNumber(dq.bytes) ?? asNumber(stats.bytes),
    columnMetrics: columnMetrics(dq),
    assertions: assertionsOf(dqa),
    columnLineage: columnLineageOf(asRecord(facets.columnLineage)),
    facets: Object.fromEntries(Object.entries(facets).filter(([k]) => k !== 'schema' && k !== 'columnLineage')),
    tags: tagList(facets.tags),
  };
}

/** Splits a request body into events: a single event, an array, or `{ events: [...] }`. */
export function eventList(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const obj = asRecord(body);
  if (Array.isArray(obj.events)) return obj.events;
  return [body];
}
