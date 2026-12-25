// Read models for the data-observability API and UI: jobs, runs (with Gantt and critical path),
// duration bands, failure groups, datasets, issues, monitors, warehouse connections and setup.
import { and, desc, eq, gte, ilike, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { DB } from '../../db/client';
import {
  alerts,
  dataobsAssertions,
  dataobsCheckResults,
  dataobsChecks,
  dataobsConnections,
  dataobsDatasets,
  dataobsDatasetVersions,
  dataobsEvents,
  dataobsIssues,
  dataobsJobs,
  dataobsLineageEdges,
  dataobsMonitors,
  dataobsRuns,
  dataobsSchemaChanges,
  incidentAlerts,
  incidents,
  ingestKeys,
  services,
} from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type {
  AssertionStatus,
  CheckResult,
  ColumnMetric,
  DataAssertion,
  DataIssue,
  DataJobDetail,
  DataJobRow,
  DataMonitor,
  DataMonitorConfig,
  DataMonitorTarget,
  DataMonitorType,
  DataOverview,
  DataRunDetail,
  DataRunRow,
  DataRunState,
  DataSetupInfo,
  DataSeverity,
  DatasetDetail,
  DatasetRef,
  DatasetRow,
  DurationPoint,
  FailureGroup,
  GanttRow,
  JobRef,
  SchemaChange,
  TestSummary,
  WarehouseCheck,
  WarehouseCheckType,
  WarehouseConnection,
  WarehouseKind,
} from '../../shared/dataobs';
import { jobShortName } from '../../shared/dataobs';
import { datasetColumnLineage, datasetHealth, parentNames } from './lineage';
import { jobLateFinding, monitorsByEntity, recentRuns, type MonitorRow } from './monitors';
import { DAY, HOUR, iso, median, quantile, robustBand } from './util';

type JobRowT = typeof dataobsJobs.$inferSelect;
type RunRowT = typeof dataobsRuns.$inferSelect;
type DatasetRowT = typeof dataobsDatasets.$inferSelect;
type IssueRowT = typeof dataobsIssues.$inferSelect;
type ConnectionRowT = typeof dataobsConnections.$inferSelect;
type CheckRowT = typeof dataobsChecks.$inferSelect;

const STALE_MS = DAY + 6 * HOUR;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID.test(s);
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const rowsOf = <T>(res: unknown): T[] => ((res as { rows?: T[] }).rows ?? []) as T[];

async function countBy(db: DB, column: SQL, from: SQL, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const res = await db.execute(sql`SELECT ${column} AS k, count(*)::int AS n FROM ${from} AND ${column} IN (${sql.join(
      chunk.map((id) => sql`${id}`),
      sql`, `,
    )}) GROUP BY ${column}`);
    for (const r of rowsOf<{ k: string; n: number }>(res)) out.set(String(r.k), Number(r.n));
  }
  return out;
}

const openIssueCounts = (db: DB, ids: string[]) => countBy(db, sql`entity_id`, sql`dataobs_issues WHERE status = 'open'`, ids);

// ------------------------------------------------------------------------------------------ jobs

export const jobRef = (j: Pick<JobRowT, 'id' | 'namespace' | 'name' | 'integration' | 'lastState' | 'owner'>): JobRef => ({
  id: j.id,
  namespace: j.namespace,
  name: j.name,
  integration: j.integration,
  lastState: (j.lastState as DataRunState | null) ?? null,
  owner: j.owner,
});

export const datasetRef = (d: Pick<DatasetRowT, 'id' | 'namespace' | 'name' | 'platform' | 'lastUpdatedAt'>): DatasetRef => ({
  id: d.id,
  namespace: d.namespace,
  name: d.name,
  platform: d.platform,
  lastUpdatedAt: iso(d.lastUpdatedAt),
});

/** API rows for jobs: parent name, child count, the last 30 runs, success rate and open issues. */
export async function jobRows(ctx: Ctx, jobs: JobRowT[]): Promise<DataJobRow[]> {
  if (!jobs.length) return [];
  const ids = jobs.map((j) => j.id);
  const [parents, children, recent, issues] = await Promise.all([
    parentNames(ctx, jobs),
    countBy(ctx.db, sql`parent_job_id`, sql`dataobs_jobs WHERE parent_job_id IS NOT NULL`, ids),
    recentRuns(ctx.db, ids, 30),
    openIssueCounts(ctx.db, ids),
  ]);
  return jobs.map((j) => {
    const runs = recent.get(j.id) ?? [];
    const done = runs.filter((r) => r.state !== 'running');
    const ok = done.filter((r) => r.state === 'success');
    return {
      id: j.id,
      namespace: j.namespace,
      name: j.name,
      integration: j.integration,
      jobType: j.jobType,
      processingType: j.processingType,
      parentJobId: j.parentJobId,
      parentName: j.parentJobId ? (parents.get(j.parentJobId) ?? null) : null,
      owner: j.owner,
      description: j.description,
      schedule: j.schedule,
      expectedEveryMinutes: j.expectedEveryMinutes,
      slaMinutes: j.slaMinutes,
      tags: j.tags,
      lastState: (j.lastState as DataRunState | null) ?? null,
      lastRunAt: iso(j.lastRunAt),
      lastSuccessAt: iso(j.lastSuccessAt),
      lastDurationMs: j.lastDurationMs,
      childCount: children.get(j.id) ?? 0,
      recent: runs
        .slice()
        .reverse()
        .map((r) => ({ id: r.id, state: r.state as DataRunState, startedAt: iso(r.startedAt), durationMs: r.durationMs })),
      successRate: done.length ? Math.round((ok.length / done.length) * 1000) / 10 : null,
      p50DurationMs: median(ok.map((r) => r.durationMs).filter((d): d is number => d !== null)),
      openIssues: issues.get(j.id) ?? 0,
    };
  });
}

export interface JobListQuery {
  q?: string;
  integration?: string;
  state?: string;
  topLevel?: boolean;
  parentId?: string;
  sort?: 'recent' | 'name' | 'failing';
  limit: number;
  offset: number;
}

export async function listJobs(ctx: Ctx, query: JobListQuery): Promise<{ jobs: DataJobRow[]; total: number; integrations: string[] }> {
  const J = dataobsJobs;
  const conds: SQL[] = [];
  if (query.q?.trim()) conds.push(or(ilike(J.name, like(query.q.trim())), ilike(J.namespace, like(query.q.trim())), ilike(J.owner, like(query.q.trim())))!);
  if (query.integration) conds.push(eq(J.integration, query.integration));
  if (query.state === 'never') conds.push(isNull(J.lastState));
  else if (query.state) conds.push(eq(J.lastState, query.state));
  if (query.topLevel) conds.push(isNull(J.parentJobId));
  if (query.parentId) conds.push(eq(J.parentJobId, query.parentId));
  const where = conds.length ? and(...conds) : undefined;
  const [[total], integrations] = await Promise.all([
    ctx.db.select({ n: sql<number>`count(*)::int` }).from(J).where(where),
    ctx.db.selectDistinct({ i: J.integration }).from(J).orderBy(J.integration).limit(100),
  ]);
  const order =
    query.sort === 'name'
      ? [J.name]
      : query.sort === 'failing'
        ? [sql`CASE WHEN ${J.lastState} = 'failed' THEN 0 WHEN ${J.lastState} = 'aborted' THEN 1 ELSE 2 END`, sql`${J.lastRunAt} DESC NULLS LAST`, J.name]
        : [sql`${J.lastRunAt} DESC NULLS LAST`, J.name];
  const list = await ctx.db
    .select()
    .from(J)
    .where(where)
    .orderBy(...order)
    .limit(query.limit)
    .offset(query.offset);
  return { jobs: await jobRows(ctx, list), total: Number(total?.n ?? 0), integrations: integrations.map((x) => x.i) };
}

async function edgesOf(ctx: Ctx, jobIds: string[]): Promise<{ inputs: DatasetRef[]; outputs: DatasetRef[] }> {
  if (!jobIds.length) return { inputs: [], outputs: [] };
  const E = dataobsLineageEdges;
  const D = dataobsDatasets;
  const rows = await ctx.db
    .select({ direction: E.direction, id: D.id, namespace: D.namespace, name: D.name, platform: D.platform, lastUpdatedAt: D.lastUpdatedAt })
    .from(E)
    .innerJoin(D, eq(E.datasetId, D.id))
    .where(inArray(E.jobId, jobIds))
    .orderBy(D.name)
    .limit(2000);
  const outputs = new Map<string, DatasetRef>();
  const inputs = new Map<string, DatasetRef>();
  for (const r of rows) (r.direction === 'output' ? outputs : inputs).set(r.id, datasetRef(r));
  // For a pipeline, datasets produced by its own tasks are intermediate, not inputs.
  for (const id of outputs.keys()) if (jobIds.length > 1) inputs.delete(id);
  return { inputs: [...inputs.values()], outputs: [...outputs.values()] };
}

export async function jobDetail(ctx: Ctx, id: string, now = Date.now()): Promise<DataJobDetail | null> {
  if (!isUuid(id)) return null;
  const [job] = await ctx.db.select().from(dataobsJobs).where(eq(dataobsJobs.id, id));
  if (!job) return null;
  const childJobs = await ctx.db.select().from(dataobsJobs).where(eq(dataobsJobs.parentJobId, id)).orderBy(dataobsJobs.name).limit(500);
  const [[row], children, parentRow, statsRes, edges, monitors, issueRows] = await Promise.all([
    jobRows(ctx, [job]),
    jobRows(ctx, childJobs),
    job.parentJobId ? ctx.db.select().from(dataobsJobs).where(eq(dataobsJobs.id, job.parentJobId)) : Promise.resolve([]),
    ctx.db.execute(sql`
      SELECT count(*)::int AS runs,
        count(*) FILTER (WHERE state = 'success')::int AS success,
        count(*) FILTER (WHERE state IN ('failed', 'aborted'))::int AS failed,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE state = 'success') AS p50,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE state = 'success') AS p95,
        avg(duration_ms) FILTER (WHERE state = 'success') AS avg
      FROM dataobs_runs WHERE job_id = ${id} AND started_at >= ${new Date(now - 30 * DAY).toISOString()}::timestamptz`),
    edgesOf(ctx, [id, ...childJobs.map((c) => c.id)]),
    monitorsByEntity(ctx, 'job', job),
    ctx.db
      .select()
      .from(dataobsIssues)
      .where(and(eq(dataobsIssues.entityKind, 'job'), eq(dataobsIssues.entityId, id)))
      .orderBy(desc(dataobsIssues.openedAt))
      .limit(20),
  ]);
  const s = rowsOf<Record<string, unknown>>(statsRes)[0] ?? {};
  const runs = Number(s.runs ?? 0);
  const success = Number(s.success ?? 0);
  const failed = Number(s.failed ?? 0);
  const round = (v: unknown) => (num(v) === null ? null : Math.round(num(v)!));
  return {
    job: { ...row!, sql: job.sql, sourceCode: job.sourceCode, facets: job.facets, manual: job.manual },
    parent: parentRow[0] ? jobRef(parentRow[0]) : null,
    children,
    stats: {
      runs,
      success,
      failed,
      successRate: success + failed ? Math.round((success / (success + failed)) * 1000) / 10 : null,
      p50DurationMs: round(s.p50),
      p95DurationMs: round(s.p95),
      avgDurationMs: round(s.avg),
    },
    inputs: edges.inputs,
    outputs: edges.outputs,
    monitors: await toMonitors(ctx, monitors),
    issues: await toIssues(ctx, issueRows),
  };
}

// ------------------------------------------------------------------------------------------ runs

function runRow(r: RunRowT, job: Pick<JobRowT, 'name' | 'namespace' | 'integration'>, childCount = 0): DataRunRow {
  return {
    id: r.id,
    runId: r.runId,
    jobId: r.jobId,
    jobName: job.name,
    jobNamespace: job.namespace,
    integration: job.integration,
    state: r.state as DataRunState,
    startedAt: iso(r.startedAt),
    endedAt: iso(r.endedAt),
    durationMs: r.durationMs,
    nominalStart: iso(r.nominalStart),
    nominalEnd: iso(r.nominalEnd),
    attempt: r.attempt,
    errorMessage: r.errorMessage,
    parentRunId: r.parentRunId,
    rootRunId: r.rootRunId,
    traceId: r.traceId,
    spanId: r.spanId,
    synthetic: r.synthetic,
    childCount,
  };
}

async function runRows(ctx: Ctx, list: Array<{ r: RunRowT; j: JobRowT }>): Promise<DataRunRow[]> {
  const kids = await countBy(
    ctx.db,
    sql`parent_run_id`,
    sql`dataobs_runs WHERE parent_run_id IS NOT NULL`,
    list.map((x) => x.r.runId),
  );
  return list.map(({ r, j }) => runRow(r, j, kids.get(r.runId) ?? 0));
}

export interface RunListQuery {
  jobId?: string;
  /** Include the runs of the job's tasks too. */
  withChildren?: boolean;
  state?: string;
  integration?: string;
  q?: string;
  topLevel?: boolean;
  since?: Date;
  before?: Date;
  limit: number;
}

export async function listRuns(ctx: Ctx, query: RunListQuery): Promise<DataRunRow[]> {
  const R = dataobsRuns;
  const J = dataobsJobs;
  const conds: SQL[] = [];
  if (query.jobId) {
    if (!isUuid(query.jobId)) return [];
    conds.push(query.withChildren ? or(eq(R.jobId, query.jobId), eq(J.parentJobId, query.jobId))! : eq(R.jobId, query.jobId));
  }
  if (query.state) conds.push(eq(R.state, query.state));
  if (query.integration) conds.push(eq(J.integration, query.integration));
  if (query.q?.trim()) conds.push(or(ilike(J.name, like(query.q.trim())), ilike(R.errorMessage, like(query.q.trim())), eq(R.runId, query.q.trim()))!);
  if (query.topLevel) conds.push(isNull(R.parentRunId));
  if (query.since) conds.push(gte(R.startedAt, query.since));
  if (query.before) conds.push(lt(R.startedAt, query.before));
  const list = await ctx.db
    .select({ r: R, j: J })
    .from(R)
    .innerJoin(J, eq(R.jobId, J.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(sql`${R.startedAt} DESC NULLS LAST`, desc(R.createdAt))
    .limit(query.limit);
  return runRows(ctx, list);
}

async function findRun(ctx: Ctx, idOrRunId: string): Promise<{ r: RunRowT; j: JobRowT } | null> {
  const R = dataobsRuns;
  if (isUuid(idOrRunId)) {
    const [byId] = await ctx.db.select({ r: R, j: dataobsJobs }).from(R).innerJoin(dataobsJobs, eq(R.jobId, dataobsJobs.id)).where(eq(R.id, idOrRunId));
    if (byId) return byId;
  }
  const [byRunId] = await ctx.db.select({ r: R, j: dataobsJobs }).from(R).innerJoin(dataobsJobs, eq(R.jobId, dataobsJobs.id)).where(eq(R.runId, idOrRunId));
  return byRunId ?? null;
}

interface CritNode {
  jobId: string;
  names: string[];
  start: number;
  end: number;
  upstream: string[];
}

/**
 * The chain of tasks that determined when the run finished: from the task that ended last, walk
 * back to the upstream task (declared upstream ids when known, otherwise any task) that ended
 * last before it started.
 */
export function criticalPath(nodes: CritNode[]): string[] {
  if (!nodes.length) return [];
  let cur = nodes.reduce((a, b) => (b.end > a.end ? b : a));
  const path = [cur.jobId];
  const seen = new Set(path);
  for (let i = 0; i < 500; i++) {
    const start = cur.start;
    let candidates = nodes.filter((n) => !seen.has(n.jobId) && n.end <= start + 1000);
    if (cur.upstream.length) {
      const named = candidates.filter((n) => n.names.some((x) => cur.upstream.includes(x)));
      if (named.length) candidates = named;
    }
    if (!candidates.length) break;
    cur = candidates.reduce((a, b) => (b.end > a.end ? b : a));
    path.unshift(cur.jobId);
    seen.add(cur.jobId);
  }
  return path;
}

const upstreamOf = (facets: Record<string, unknown>): string[] => (Array.isArray(facets.opsvorn_upstream) ? facets.opsvorn_upstream.map(String) : []);

export async function runDetail(ctx: Ctx, idOrRunId: string, now = Date.now()): Promise<DataRunDetail | null> {
  const found = await findRun(ctx, idOrRunId);
  if (!found) return null;
  const { r, j } = found;
  const R = dataobsRuns;
  const [parent, kids, events] = await Promise.all([
    r.parentRunId ? findRun(ctx, r.parentRunId) : Promise.resolve(null),
    ctx.db.select({ r: R, j: dataobsJobs }).from(R).innerJoin(dataobsJobs, eq(R.jobId, dataobsJobs.id)).where(eq(R.parentRunId, r.runId)).orderBy(R.startedAt).limit(2000),
    ctx.db
      .select({ eventType: dataobsEvents.eventType, eventTime: dataobsEvents.eventTime, producer: dataobsEvents.producer })
      .from(dataobsEvents)
      .where(eq(dataobsEvents.runId, r.runId))
      .orderBy(dataobsEvents.eventTime)
      .limit(200),
  ]);
  const [row] = await runRows(ctx, [found]);
  const parentRow = parent ? (await runRows(ctx, [parent]))[0]! : null;

  // Gantt: one row per child job (its attempts as bars), or the run itself when it has no children.
  const source = kids.length ? kids : [found];
  const byJob = new Map<string, Array<{ r: RunRowT; j: JobRowT }>>();
  for (const k of source) byJob.set(k.r.jobId, [...(byJob.get(k.r.jobId) ?? []), k]);
  const gantt: GanttRow[] = [];
  const crit: CritNode[] = [];
  for (const [jobId, list] of byJob) {
    list.sort((a, b) => a.r.attempt - b.r.attempt || (a.r.startedAt?.getTime() ?? 0) - (b.r.startedAt?.getTime() ?? 0));
    const last = list[list.length - 1]!;
    const bars = list
      .filter((x) => x.r.startedAt)
      .map((x) => ({
        id: x.r.id,
        runId: x.r.runId,
        state: x.r.state as DataRunState,
        start: x.r.startedAt!.getTime(),
        end: x.r.endedAt?.getTime() ?? null,
        attempt: x.r.attempt,
        critical: false,
        errorMessage: x.r.errorMessage,
      }));
    gantt.push({ jobId, label: kids.length ? jobShortName(last.j.name, j.name) : last.j.name, integration: last.j.integration, bars, state: last.r.state as DataRunState, critical: false });
    if (bars.length) {
      crit.push({
        jobId,
        names: [last.j.name, jobShortName(last.j.name, j.name)],
        start: bars[0]!.start,
        end: bars[bars.length - 1]!.end ?? now,
        upstream: upstreamOf(last.r.facets),
      });
    }
  }
  const path = kids.length > 1 ? criticalPath(crit) : [];
  const onPath = new Set(path);
  for (const g of gantt) {
    if (!onPath.has(g.jobId)) continue;
    g.critical = true;
    const lastBar = g.bars[g.bars.length - 1];
    if (lastBar) lastBar.critical = true;
  }
  gantt.sort((a, b) => (a.bars[0]?.start ?? Infinity) - (b.bars[0]?.start ?? Infinity) || a.label.localeCompare(b.label));

  // Pipelines (Airflow DAGs, dbt invocations) rarely report datasets themselves; their tasks do.
  const ioFromTasks = !r.inputs.length && !r.outputs.length && kids.length > 0;
  const outputIds = ioFromTasks ? [...new Set(kids.flatMap((k) => k.r.outputs))].slice(0, 200) : r.outputs;
  const written = new Set(outputIds);
  const inputIds = ioFromTasks ? [...new Set(kids.flatMap((k) => k.r.inputs))].filter((id) => !written.has(id)).slice(0, 200) : r.inputs;
  const datasetIds = [...new Set([...inputIds, ...outputIds])];
  const ds = datasetIds.length ? await ctx.db.select().from(dataobsDatasets).where(inArray(dataobsDatasets.id, datasetIds)) : [];
  const dsById = new Map(ds.map((d) => [d.id, d]));
  const runIds = [r.runId, ...kids.map((k) => k.r.runId)];
  const assertions = await assertionsFor(ctx, inArray(dataobsAssertions.runId, runIds.slice(0, 2000)), 500);
  return {
    run: { ...row!, facets: r.facets, producer: r.producer, errorStack: r.errorStack, processingEngine: r.processingEngine },
    job: { ...jobRef(j), parentJobId: j.parentJobId, sql: j.sql },
    parent: parentRow,
    gantt,
    criticalPath: path,
    inputs: inputIds.map((id) => dsById.get(id)).filter((d): d is DatasetRowT => Boolean(d)).map(datasetRef),
    outputs: outputIds.map((id) => dsById.get(id)).filter((d): d is DatasetRowT => Boolean(d)).map(datasetRef),
    ioFromTasks,
    assertions,
    events: events.map((e) => ({ eventType: e.eventType ?? 'dataset', eventTime: e.eventTime.toISOString(), producer: e.producer })),
  };
}

/** Durations of the job's recent runs with the band learned from the previous successful runs. */
export async function durationSeries(ctx: Ctx, jobId: string, limit = 120): Promise<DurationPoint[]> {
  if (!isUuid(jobId)) return [];
  const list = await ctx.db
    .select({ id: dataobsRuns.id, startedAt: dataobsRuns.startedAt, durationMs: dataobsRuns.durationMs, state: dataobsRuns.state })
    .from(dataobsRuns)
    .where(and(eq(dataobsRuns.jobId, jobId), isNotNull(dataobsRuns.durationMs), isNotNull(dataobsRuns.startedAt)))
    .orderBy(desc(dataobsRuns.startedAt))
    .limit(limit + 30);
  const runs = list.reverse();
  const out: DurationPoint[] = [];
  const history: number[] = [];
  for (const r of runs) {
    const band = history.length >= 5 ? robustBand(history.slice(-30), 3, 0.1, 30_000) : null;
    out.push({
      id: r.id,
      at: r.startedAt!.getTime(),
      durationMs: r.durationMs!,
      state: r.state as DataRunState,
      median: band?.median ?? null,
      lower: band ? Math.max(0, band.lower) : null,
      upper: band?.upper ?? null,
      anomaly: Boolean(band && r.durationMs! > band.upper),
    });
    if (r.state === 'success') history.push(r.durationMs!);
  }
  return out.slice(-limit);
}

/** Failed runs grouped by error fingerprint (a job and its tasks, or everything). */
export async function failureGroups(ctx: Ctx, opts: { jobId?: string; days?: number; now?: number } = {}): Promise<FailureGroup[]> {
  const now = opts.now ?? Date.now();
  const R = dataobsRuns;
  const J = dataobsJobs;
  const conds: SQL[] = [inArray(R.state, ['failed', 'aborted']), isNotNull(R.errorFingerprint), gte(R.startedAt, new Date(now - (opts.days ?? 14) * DAY))];
  if (opts.jobId) {
    if (!isUuid(opts.jobId)) return [];
    conds.push(or(eq(R.jobId, opts.jobId), eq(J.parentJobId, opts.jobId))!);
  }
  const list = await ctx.db
    .select({ id: R.id, fp: R.errorFingerprint, message: R.errorMessage, startedAt: R.startedAt, job: J.name, synthetic: R.synthetic })
    .from(R)
    .innerJoin(J, eq(R.jobId, J.id))
    .where(and(...conds))
    .orderBy(desc(R.startedAt))
    .limit(5000);
  const groups = new Map<string, FailureGroup>();
  for (const r of list) {
    // Assembled pipeline runs only repeat their tasks' errors.
    if (r.synthetic) continue;
    const at = iso(r.startedAt) ?? '';
    const g = groups.get(r.fp!) ?? { fingerprint: r.fp!, message: r.message ?? '', count: 0, firstSeen: at, lastSeen: at, runIds: [], jobs: [] };
    g.count++;
    if (at && at < g.firstSeen) g.firstSeen = at;
    if (at > g.lastSeen) g.lastSeen = at;
    if (g.runIds.length < 20) g.runIds.push(r.id);
    if (!g.jobs.includes(r.job) && g.jobs.length < 20) g.jobs.push(r.job);
    groups.set(r.fp!, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.lastSeen.localeCompare(a.lastSeen)).slice(0, 50);
}

// ------------------------------------------------------------------------------------------ datasets

export async function datasetRows(ctx: Ctx, list: DatasetRowT[], now = Date.now()): Promise<DatasetRow[]> {
  if (!list.length) return [];
  const ids = list.map((d) => d.id);
  const [producers, consumers, issues] = await Promise.all([
    countBy(ctx.db, sql`dataset_id`, sql`dataobs_lineage_edges WHERE direction = 'output'`, ids),
    countBy(ctx.db, sql`dataset_id`, sql`dataobs_lineage_edges WHERE direction = 'input'`, ids),
    openIssueCounts(ctx.db, ids),
  ]);
  const open = new Set([...issues.keys()]);
  return list.map((d) => ({
    id: d.id,
    namespace: d.namespace,
    name: d.name,
    platform: d.platform,
    owner: d.owner,
    description: d.description,
    tags: d.tags,
    lastUpdatedAt: iso(d.lastUpdatedAt),
    rowCount: d.rowCount,
    bytes: d.bytes,
    schemaVersion: d.schemaVersion,
    fieldCount: d.fields.length,
    lastSchemaChangeAt: iso(d.lastSchemaChangeAt),
    lastChangeBreaking: d.lastChangeBreaking,
    producers: producers.get(d.id) ?? 0,
    consumers: consumers.get(d.id) ?? 0,
    openIssues: issues.get(d.id) ?? 0,
    health: datasetHealth(d, open, now),
  }));
}

export interface DatasetListQuery {
  q?: string;
  platform?: string;
  health?: 'ok' | 'stale' | 'failing' | 'unknown';
  sort?: 'name' | 'updated' | 'stale';
  limit: number;
  offset: number;
}

export async function listDatasets(ctx: Ctx, query: DatasetListQuery, now = Date.now()): Promise<{ datasets: DatasetRow[]; total: number; platforms: string[] }> {
  const D = dataobsDatasets;
  const conds: SQL[] = [];
  if (query.q?.trim()) conds.push(or(ilike(D.name, like(query.q.trim())), ilike(D.namespace, like(query.q.trim())), ilike(D.owner, like(query.q.trim())))!);
  if (query.platform) conds.push(eq(D.platform, query.platform));
  const failing = sql`${D.id}::text IN (SELECT entity_id FROM dataobs_issues WHERE status = 'open' AND entity_id IS NOT NULL)`;
  const staleAt = new Date(now - STALE_MS).toISOString();
  if (query.health === 'failing') conds.push(failing);
  else if (query.health === 'stale') conds.push(sql`NOT (${failing}) AND ${D.lastUpdatedAt} < ${staleAt}::timestamptz`);
  else if (query.health === 'unknown') conds.push(sql`NOT (${failing}) AND ${D.lastUpdatedAt} IS NULL`);
  else if (query.health === 'ok') conds.push(sql`NOT (${failing}) AND ${D.lastUpdatedAt} >= ${staleAt}::timestamptz`);
  const where = conds.length ? and(...conds) : undefined;
  const order = query.sort === 'updated' ? [sql`${D.lastUpdatedAt} DESC NULLS LAST`, D.name] : query.sort === 'stale' ? [sql`${D.lastUpdatedAt} ASC NULLS LAST`, D.name] : [D.name];
  const [[total], list, platforms] = await Promise.all([
    ctx.db.select({ n: sql<number>`count(*)::int` }).from(D).where(where),
    ctx.db
      .select()
      .from(D)
      .where(where)
      .orderBy(...order)
      .limit(query.limit)
      .offset(query.offset),
    ctx.db.selectDistinct({ p: D.platform }).from(D).orderBy(D.platform).limit(100),
  ]);
  return { datasets: await datasetRows(ctx, list, now), total: Number(total?.n ?? 0), platforms: platforms.map((p) => p.p) };
}

function schemaChange(c: typeof dataobsSchemaChanges.$inferSelect, datasetName: string, jobName: string | null): SchemaChange {
  return {
    id: String(c.id),
    datasetId: c.datasetId,
    datasetName,
    at: c.at.toISOString(),
    runId: c.runId,
    jobName,
    fromVersion: c.fromVersion,
    toVersion: c.toVersion,
    added: c.added,
    removed: c.removed,
    retyped: c.retyped,
    breaking: c.breaking,
    source: c.source,
  };
}

export async function schemaChanges(ctx: Ctx, where: SQL | undefined, limit: number): Promise<SchemaChange[]> {
  const list = await ctx.db
    .select({ c: dataobsSchemaChanges, d: dataobsDatasets.name, j: dataobsJobs.name })
    .from(dataobsSchemaChanges)
    .innerJoin(dataobsDatasets, eq(dataobsSchemaChanges.datasetId, dataobsDatasets.id))
    .leftJoin(dataobsJobs, eq(dataobsSchemaChanges.jobId, dataobsJobs.id))
    .where(where)
    .orderBy(desc(dataobsSchemaChanges.at), desc(dataobsSchemaChanges.id))
    .limit(limit);
  return list.map((x) => schemaChange(x.c, x.d, x.j));
}

async function assertionsFor(ctx: Ctx, where: SQL, limit: number): Promise<DataAssertion[]> {
  const A = dataobsAssertions;
  const list = await ctx.db
    .select({ a: A, d: dataobsDatasets.name })
    .from(A)
    .leftJoin(dataobsDatasets, eq(A.datasetId, dataobsDatasets.id))
    .where(where)
    .orderBy(desc(A.at), desc(A.id))
    .limit(limit);
  return list.map(({ a, d }) => ({
    id: String(a.id),
    datasetId: a.datasetId,
    datasetName: d,
    column: a.column,
    name: a.name,
    status: a.status as AssertionStatus,
    severity: a.severity,
    message: a.message,
    failures: a.failures,
    source: a.source,
    at: a.at.toISOString(),
    runId: a.runId,
  }));
}

/** Per test (name + column): latest status, pass/fail counts, history and flakiness. */
export function summarizeTests(list: DataAssertion[]): TestSummary[] {
  const groups = new Map<string, DataAssertion[]>();
  for (const a of list) {
    const key = `${a.name}\u0000${a.column ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }
  const out: TestSummary[] = [];
  for (const items of groups.values()) {
    items.sort((a, b) => a.at.localeCompare(b.at));
    const last = items[items.length - 1]!;
    const recent = items.slice(-20).map((a) => a.status);
    const bad = (s: AssertionStatus) => s === 'fail' || s === 'error' || s === 'warn';
    let flips = 0;
    for (let i = 1; i < recent.length; i++) if (bad(recent[i]!) !== bad(recent[i - 1]!)) flips++;
    out.push({
      name: last.name,
      column: last.column,
      latestStatus: last.status,
      lastRunAt: last.at,
      passes: items.filter((a) => a.status === 'pass').length,
      failures: items.filter((a) => bad(a.status)).length,
      flaky: flips >= 3,
      history: recent,
      message: last.message,
    });
  }
  const rank = (s: AssertionStatus) => (s === 'fail' || s === 'error' ? 0 : s === 'warn' ? 1 : 2);
  return out.sort((a, b) => rank(a.latestStatus) - rank(b.latestStatus) || Number(b.flaky) - Number(a.flaky) || a.name.localeCompare(b.name));
}

export function columnMetrics(m: Record<string, Record<string, number | null>>, rowCount: number | null, at: Date): ColumnMetric[] {
  return Object.entries(m)
    .map(([column, v]) => {
      const count = v.count ?? rowCount;
      const nullCount = v.nullCount ?? null;
      return {
        column,
        count: count ?? null,
        nullCount,
        nullRate: nullCount !== null && count ? Math.round((nullCount / count) * 10000) / 100 : null,
        distinctCount: v.distinctCount ?? null,
        min: v.min ?? null,
        max: v.max ?? null,
        at: at.toISOString(),
      };
    })
    .sort((a, b) => a.column.localeCompare(b.column));
}

export async function datasetDetail(ctx: Ctx, id: string, now = Date.now()): Promise<DatasetDetail | null> {
  if (!isUuid(id)) return null;
  const [d] = await ctx.db.select().from(dataobsDatasets).where(eq(dataobsDatasets.id, id));
  if (!d) return null;
  const E = dataobsLineageEdges;
  const V = dataobsDatasetVersions;
  const [[row], history, versions, profile, edgeJobs, tests, columnLineage, monitors, issueRows, checkRows] = await Promise.all([
    datasetRows(ctx, [d], now),
    schemaChanges(ctx, eq(dataobsSchemaChanges.datasetId, id), 50),
    ctx.db
      .select({ v: V, j: dataobsJobs.name })
      .from(V)
      .leftJoin(dataobsJobs, eq(V.jobId, dataobsJobs.id))
      .where(and(eq(V.datasetId, id), sql`${V.source} <> 'profile'`))
      .orderBy(desc(V.at), desc(V.id))
      .limit(200),
    ctx.db
      .select()
      .from(V)
      .where(and(eq(V.datasetId, id), sql`${V.columnMetrics} <> '{}'::jsonb`))
      .orderBy(desc(V.at), desc(V.id))
      .limit(1),
    ctx.db.select({ direction: E.direction, job: dataobsJobs }).from(E).innerJoin(dataobsJobs, eq(E.jobId, dataobsJobs.id)).where(eq(E.datasetId, id)).limit(500),
    assertionsFor(ctx, and(eq(dataobsAssertions.datasetId, id), gte(dataobsAssertions.at, new Date(now - 30 * DAY)))!, 2000),
    datasetColumnLineage(ctx, id),
    monitorsByEntity(ctx, 'dataset', d),
    ctx.db
      .select()
      .from(dataobsIssues)
      .where(and(eq(dataobsIssues.entityKind, 'dataset'), eq(dataobsIssues.entityId, id)))
      .orderBy(desc(dataobsIssues.openedAt))
      .limit(20),
    ctx.db.select({ c: dataobsChecks, n: dataobsConnections.name }).from(dataobsChecks).innerJoin(dataobsConnections, eq(dataobsChecks.connectionId, dataobsConnections.id)).where(eq(dataobsChecks.datasetId, id)),
  ]);
  const producers = edgeJobs.filter((e) => e.direction === 'output').map((e) => e.job);
  const consumers = edgeJobs.filter((e) => e.direction === 'input').map((e) => e.job);
  // One hop through the producing and consuming jobs.
  const neighbours = async (jobIds: string[], direction: 'input' | 'output') => {
    if (!jobIds.length) return [];
    const list = await ctx.db
      .selectDistinct({ id: dataobsDatasets.id, namespace: dataobsDatasets.namespace, name: dataobsDatasets.name, platform: dataobsDatasets.platform, lastUpdatedAt: dataobsDatasets.lastUpdatedAt })
      .from(E)
      .innerJoin(dataobsDatasets, eq(E.datasetId, dataobsDatasets.id))
      .where(and(inArray(E.jobId, jobIds), eq(E.direction, direction), sql`${E.datasetId} <> ${id}`))
      .orderBy(dataobsDatasets.name)
      .limit(200);
    return list.map(datasetRef);
  };
  const [upstream, downstream] = await Promise.all([
    neighbours(
      producers.map((j) => j.id),
      'input',
    ),
    neighbours(
      consumers.map((j) => j.id),
      'output',
    ),
  ]);
  const latest = profile[0];
  return {
    dataset: { ...row!, facets: d.facets, dataSource: d.dataSource, manual: d.manual },
    fields: d.fields,
    schemaHistory: history,
    versions: versions
      .map(({ v, j }) => ({ at: v.at.toISOString(), rowCount: v.rowCount, bytes: v.bytes, runId: v.runId, jobName: j, schemaChanged: v.schemaChanged, version: v.version }))
      .reverse(),
    tests: summarizeTests(tests),
    columns: latest ? columnMetrics(latest.columnMetrics, latest.rowCount ?? d.rowCount, latest.at) : [],
    producers: producers.map(jobRef),
    consumers: consumers.map(jobRef),
    upstream,
    downstream,
    columnLineage,
    monitors: await toMonitors(ctx, monitors),
    issues: await toIssues(ctx, issueRows),
    checks: checkRows.map((x) => toCheck(x.c, x.n)),
  };
}

// ------------------------------------------------------------------------------------------ monitors and issues

export async function toMonitors(ctx: Ctx, list: MonitorRow[]): Promise<DataMonitor[]> {
  if (!list.length) return [];
  const serviceIds = [...new Set(list.map((m) => m.serviceId).filter((x): x is string => Boolean(x)))];
  const [svc, open] = await Promise.all([
    serviceIds.length ? ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, serviceIds)) : Promise.resolve([]),
    countBy(
      ctx.db,
      sql`monitor_id`,
      sql`dataobs_issues WHERE status = 'open'`,
      list.map((m) => m.id),
    ),
  ]);
  const names = new Map(svc.map((s) => [s.id, s.name]));
  return list.map((m) => ({
    id: m.id,
    name: m.name,
    type: m.type as DataMonitorType,
    target: m.target as unknown as DataMonitorTarget,
    config: m.config as DataMonitorConfig,
    severity: m.severity as DataSeverity,
    serviceId: m.serviceId,
    serviceName: m.serviceId ? (names.get(m.serviceId) ?? null) : null,
    channelIds: m.channelIds,
    enabled: m.enabled,
    template: m.template,
    state: m.state as DataMonitor['state'],
    stateReason: m.stateReason,
    lastEvaluatedAt: iso(m.lastEvaluatedAt),
    lastTriggeredAt: iso(m.lastTriggeredAt),
    openIssues: open.get(m.id) ?? 0,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
  }));
}

export async function toIssues(ctx: Ctx, list: IssueRowT[]): Promise<DataIssue[]> {
  if (!list.length) return [];
  const monitorIds = [...new Set(list.map((i) => i.monitorId).filter((x): x is string => Boolean(x)))];
  const checkIds = [...new Set(list.map((i) => i.checkId).filter((x): x is string => Boolean(x)))];
  const alertIds = [...new Set(list.map((i) => i.alertId).filter((x): x is number => x !== null))];
  const [mons, checks, alertRows, linked] = await Promise.all([
    monitorIds.length ? ctx.db.select({ id: dataobsMonitors.id, name: dataobsMonitors.name }).from(dataobsMonitors).where(inArray(dataobsMonitors.id, monitorIds)) : Promise.resolve([]),
    checkIds.length ? ctx.db.select({ id: dataobsChecks.id, name: dataobsChecks.name }).from(dataobsChecks).where(inArray(dataobsChecks.id, checkIds)) : Promise.resolve([]),
    alertIds.length ? ctx.db.select({ id: alerts.id, status: alerts.status }).from(alerts).where(inArray(alerts.id, alertIds)) : Promise.resolve([]),
    alertIds.length ? incidentsForAlerts(ctx, alertIds) : Promise.resolve(new Map<number, DataIssue['incidents']>()),
  ]);
  const names = new Map<string, string>([...mons.map((m) => [m.id, m.name] as const), ...checks.map((c) => [c.id, c.name] as const)]);
  const alertStatus = new Map(alertRows.map((a) => [a.id, a.status]));
  return list.map((i) => ({
    id: String(i.id),
    monitorId: i.monitorId,
    checkId: i.checkId,
    sourceName: names.get(i.monitorId ?? i.checkId ?? '') ?? (i.monitorId || i.checkId ? '(deleted)' : ''),
    type: i.type,
    entityKind: i.entityKind as DataIssue['entityKind'],
    entityId: i.entityId,
    entityName: i.entityName,
    status: i.status as DataIssue['status'],
    severity: i.severity as DataSeverity,
    summary: i.summary,
    details: i.details,
    openedAt: i.openedAt.toISOString(),
    resolvedAt: iso(i.resolvedAt),
    lastSeenAt: i.lastSeenAt.toISOString(),
    alertId: i.alertId,
    alertStatus: i.alertId !== null ? (alertStatus.get(i.alertId) ?? null) : null,
    incidents: i.alertId !== null ? (linked.get(i.alertId) ?? []) : [],
    impact: i.impact ?? null,
  }));
}

async function incidentsForAlerts(ctx: Ctx, alertIds: number[]): Promise<Map<number, DataIssue['incidents']>> {
  const out = new Map<number, DataIssue['incidents']>();
  const add = (alertId: number, inc: { id: string; title: string; status: string; state: string | null }) => {
    const list = out.get(alertId) ?? [];
    if (!list.some((x) => x.id === inc.id)) list.push({ id: inc.id, title: inc.title, status: inc.state ?? inc.status });
    out.set(alertId, list);
  };
  const I = incidents;
  const cols = { id: I.id, title: I.title, status: I.status, state: I.state };
  const [direct, viaLink] = await Promise.all([
    ctx.db.select({ ...cols, alertId: I.alertId }).from(I).where(inArray(I.alertId, alertIds)),
    ctx.db.select({ ...cols, alertId: incidentAlerts.alertId }).from(incidentAlerts).innerJoin(I, eq(incidentAlerts.incidentId, I.id)).where(inArray(incidentAlerts.alertId, alertIds)),
  ]);
  for (const r of [...direct, ...viaLink]) if (r.alertId !== null) add(r.alertId, r);
  return out;
}

export interface IssueListQuery {
  status?: 'open' | 'resolved' | 'all';
  monitorId?: string;
  checkId?: string;
  entityId?: string;
  limit: number;
}

export async function listIssues(ctx: Ctx, query: IssueListQuery): Promise<DataIssue[]> {
  const I = dataobsIssues;
  const conds: SQL[] = [];
  if (query.status && query.status !== 'all') conds.push(eq(I.status, query.status));
  if (query.monitorId) conds.push(isUuid(query.monitorId) ? eq(I.monitorId, query.monitorId) : sql`false`);
  if (query.checkId) conds.push(isUuid(query.checkId) ? eq(I.checkId, query.checkId) : sql`false`);
  if (query.entityId) conds.push(eq(I.entityId, query.entityId));
  const list = await ctx.db
    .select()
    .from(I)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(sql`CASE WHEN ${I.status} = 'open' THEN 0 ELSE 1 END`, desc(I.openedAt))
    .limit(query.limit);
  return toIssues(ctx, list);
}

// ------------------------------------------------------------------------------------------ connections and checks

export function toConnection(c: ConnectionRowT, checkCount: number): WarehouseConnection {
  return {
    id: c.id,
    name: c.name,
    kind: c.kind as WarehouseKind,
    host: c.host,
    port: c.port,
    database: c.database,
    user: c.user,
    locationId: c.locationId,
    ssl: c.ssl as WarehouseConnection['ssl'],
    namespace: c.namespace,
    schemas: c.schemas,
    hasPassword: Boolean(c.secret),
    snapshotEveryMinutes: c.snapshotEveryMinutes,
    status: c.status as WarehouseConnection['status'],
    lastTestedAt: iso(c.lastTestedAt),
    lastError: c.lastError,
    lastSnapshotAt: iso(c.lastSnapshotAt),
    tableCount: c.tableCount,
    checkCount,
    createdAt: c.createdAt.toISOString(),
  };
}

export function toCheck(c: CheckRowT, connectionName: string): WarehouseCheck {
  return {
    id: c.id,
    connectionId: c.connectionId,
    connectionName,
    name: c.name,
    type: c.type as WarehouseCheckType,
    table: c.table,
    column: c.column,
    sql: c.sql,
    op: c.op as WarehouseCheck['op'],
    threshold: c.threshold,
    everyMinutes: c.everyMinutes,
    enabled: c.enabled,
    severity: c.severity as DataSeverity,
    serviceId: c.serviceId,
    channelIds: c.channelIds,
    datasetId: c.datasetId,
    lastRunAt: iso(c.lastRunAt),
    lastStatus: (c.lastStatus as WarehouseCheck['lastStatus']) ?? null,
    lastValue: c.lastValue,
    lastMessage: c.lastMessage,
    createdAt: c.createdAt.toISOString(),
  };
}

export const toCheckResult = (r: typeof dataobsCheckResults.$inferSelect): CheckResult => ({
  id: String(r.id),
  at: r.at.toISOString(),
  status: r.status as CheckResult['status'],
  value: r.value,
  durationMs: r.durationMs,
  message: r.message,
  violations: r.violations,
  samples: r.samples,
});

// ------------------------------------------------------------------------------------------ overview and setup

export async function overview(ctx: Ctx, now = Date.now()): Promise<DataOverview> {
  const J = dataobsJobs;
  const D = dataobsDatasets;
  const R = dataobsRuns;
  const since = new Date(now - DAY);
  const staleAt = new Date(now - STALE_MS);
  const [counts, failingRows, scheduled, staleRows, issueRows, recent, changes, hourly] = await Promise.all([
    ctx.db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM dataobs_jobs) AS jobs,
        (SELECT count(*)::int FROM dataobs_jobs WHERE last_state = 'failed') AS failing_jobs,
        (SELECT count(*)::int FROM dataobs_datasets) AS datasets,
        (SELECT count(*)::int FROM dataobs_datasets WHERE last_updated_at < ${staleAt.toISOString()}::timestamptz) AS stale,
        (SELECT count(*)::int FROM dataobs_issues WHERE status = 'open') AS open_issues,
        (SELECT count(*)::int FROM dataobs_runs WHERE parent_run_id IS NULL AND started_at >= ${since.toISOString()}::timestamptz) AS runs,
        (SELECT count(*)::int FROM dataobs_runs WHERE parent_run_id IS NULL AND started_at >= ${since.toISOString()}::timestamptz AND state IN ('failed', 'aborted')) AS failed,
        (SELECT count(*)::int FROM dataobs_runs WHERE parent_run_id IS NULL AND started_at >= ${since.toISOString()}::timestamptz AND state = 'success') AS success`),
    ctx.db
      .select()
      .from(J)
      .where(eq(J.lastState, 'failed'))
      .orderBy(sql`CASE WHEN ${J.parentJobId} IS NULL THEN 0 ELSE 1 END`, sql`${J.lastRunAt} DESC NULLS LAST`)
      .limit(10),
    ctx.db
      .select()
      .from(J)
      .where(and(isNull(J.parentJobId), or(isNotNull(J.schedule), isNotNull(J.expectedEveryMinutes))))
      .limit(500),
    ctx.db.select().from(D).where(lt(D.lastUpdatedAt, staleAt)).orderBy(D.lastUpdatedAt).limit(10),
    ctx.db.select().from(dataobsIssues).where(eq(dataobsIssues.status, 'open')).orderBy(desc(dataobsIssues.openedAt)).limit(20),
    listRuns(ctx, { topLevel: true, limit: 15 }),
    schemaChanges(ctx, undefined, 10),
    ctx.db.execute(sql`
      SELECT floor(extract(epoch FROM started_at) / 3600)::bigint * 3600000 AS at,
        count(*) FILTER (WHERE state = 'success')::int AS success,
        count(*) FILTER (WHERE state IN ('failed', 'aborted'))::int AS failed,
        count(*) FILTER (WHERE state NOT IN ('success', 'failed', 'aborted'))::int AS other
      FROM ${R} WHERE parent_run_id IS NULL AND started_at >= ${since.toISOString()}::timestamptz
      GROUP BY 1 ORDER BY 1`),
  ]);
  const c = rowsOf<Record<string, unknown>>(counts)[0] ?? {};
  // Late: the job_late rule with default settings on every scheduled pipeline.
  const runsByJob = await recentRuns(
    ctx.db,
    scheduled.map((j) => j.id),
    5,
  );
  const lateJobs: Array<{ job: JobRowT; reason: string }> = [];
  for (const j of scheduled) {
    const f = jobLateFinding(j, runsByJob.get(j.id) ?? [], { graceMinutes: 30 }, now);
    if (f.status === 'alert') lateJobs.push({ job: j, reason: f.summary ?? 'late' });
  }
  const [failing, late, stale, issueList, incidentList] = await Promise.all([
    jobRows(ctx, failingRows),
    jobRows(
      ctx,
      lateJobs.slice(0, 10).map((x) => x.job),
    ),
    datasetRows(ctx, staleRows, now),
    toIssues(ctx, issueRows),
    dataIncidents(ctx, now),
  ]);
  const buckets = new Map(rowsOf<Record<string, unknown>>(hourly).map((h) => [Number(h.at), h]));
  const startHour = Math.floor((now - DAY) / HOUR) * HOUR;
  const runsByHour: DataOverview['runsByHour'] = [];
  for (let t = startHour + HOUR; t <= now; t += HOUR) {
    const h = buckets.get(t);
    runsByHour.push({ at: t, success: Number(h?.success ?? 0), failed: Number(h?.failed ?? 0), other: Number(h?.other ?? 0) });
  }
  const success = Number(c.success ?? 0);
  const failed = Number(c.failed ?? 0);
  return {
    counts: {
      jobs: Number(c.jobs ?? 0),
      failingJobs: Number(c.failing_jobs ?? 0),
      lateJobs: lateJobs.length,
      datasets: Number(c.datasets ?? 0),
      staleDatasets: Number(c.stale ?? 0),
      openIssues: Number(c.open_issues ?? 0),
      runs24h: Number(c.runs ?? 0),
      failedRuns24h: failed,
      successRate24h: success + failed ? Math.round((success / (success + failed)) * 1000) / 10 : null,
    },
    failing,
    late: late.map((job) => ({ job, reason: lateJobs.find((x) => x.job.id === job.id)?.reason ?? 'late' })),
    stale,
    issues: issueList,
    incidents: incidentList,
    recentRuns: recent,
    schemaChanges: changes,
    runsByHour,
  };
}

/** Incidents declared from alerts raised by data issues (last 30 days). */
async function dataIncidents(ctx: Ctx, now: number): Promise<DataOverview['incidents']> {
  const list = await ctx.db
    .select({ alertId: dataobsIssues.alertId, summary: dataobsIssues.summary })
    .from(dataobsIssues)
    .where(and(isNotNull(dataobsIssues.alertId), gte(dataobsIssues.openedAt, new Date(now - 30 * DAY))))
    .orderBy(desc(dataobsIssues.openedAt))
    .limit(500);
  const alertIds = [...new Set(list.map((i) => i.alertId!))];
  if (!alertIds.length) return [];
  const summaries = new Map(list.map((i) => [i.alertId!, i.summary]));
  const I = incidents;
  const cols = { id: I.id, title: I.title, status: I.status, state: I.state, severity: I.severity, createdAt: I.createdAt };
  const [direct, viaLink] = await Promise.all([
    ctx.db.select({ ...cols, alertId: I.alertId }).from(I).where(inArray(I.alertId, alertIds)),
    ctx.db.select({ ...cols, alertId: incidentAlerts.alertId }).from(incidentAlerts).innerJoin(I, eq(incidentAlerts.incidentId, I.id)).where(inArray(incidentAlerts.alertId, alertIds)),
  ]);
  const seen = new Map<string, DataOverview['incidents'][number]>();
  for (const r of [...direct, ...viaLink]) {
    if (seen.has(r.id)) continue;
    seen.set(r.id, { id: r.id, title: r.title, status: r.state ?? r.status, severity: r.severity, createdAt: r.createdAt.toISOString(), alertSummary: summaries.get(r.alertId!) ?? '' });
  }
  return [...seen.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);
}

export async function setupInfo(ctx: Ctx): Promise<DataSetupInfo> {
  const base = ctx.config.baseUrl.replace(/\/$/, '');
  const E = dataobsEvents;
  const [[keys], [jobs], [last], producers] = await Promise.all([
    ctx.db.select({ n: sql<number>`count(*)::int` }).from(ingestKeys),
    ctx.db.select({ n: sql<number>`count(*)::int` }).from(dataobsJobs),
    ctx.db.select({ at: sql<unknown>`max(${E.receivedAt})` }).from(E),
    ctx.db
      .select({ producer: E.producer, integration: sql<string>`coalesce(max(${E.integration}), '')`, events: sql<number>`count(*)::int`, lastSeen: sql<unknown>`max(${E.receivedAt})` })
      .from(E)
      .groupBy(E.producer)
      .orderBy(sql`max(${E.receivedAt}) DESC`)
      .limit(20),
  ]);
  const toIso = (v: unknown) => (v ? new Date(v as string | Date).toISOString() : null);
  return {
    baseUrl: base,
    lineageUrl: `${base}/api/v1/lineage`,
    dbtUploadUrl: `${base}/api/v1/data/dbt/runs`,
    ingestKeys: Number(keys?.n ?? 0),
    jobs: Number(jobs?.n ?? 0),
    lastEventAt: toIso(last?.at),
    producers: producers.map((p) => ({ producer: p.producer, integration: p.integration, events: Number(p.events), lastSeen: toIso(p.lastSeen) ?? '' })),
  };
}

/** Jobs and datasets whose name matches, for search boxes (lineage focus, monitor targets). */
export async function searchEntities(ctx: Ctx, q: string, limit = 10): Promise<{ jobs: JobRef[]; datasets: DatasetRef[] }> {
  const term = q.trim();
  if (!term) return { jobs: [], datasets: [] };
  const J = dataobsJobs;
  const D = dataobsDatasets;
  const [jobs, datasets] = await Promise.all([
    ctx.db
      .select()
      .from(J)
      .where(or(ilike(J.name, like(term)), ilike(J.namespace, like(term))))
      .orderBy(sql`CASE WHEN ${J.parentJobId} IS NULL THEN 0 ELSE 1 END`, sql`length(${J.name})`, J.name)
      .limit(limit),
    ctx.db
      .select()
      .from(D)
      .where(or(ilike(D.name, like(term)), ilike(D.namespace, like(term))))
      .orderBy(sql`length(${D.name})`, D.name)
      .limit(limit),
  ]);
  return { jobs: jobs.map(jobRef), datasets: datasets.map(datasetRef) };
}

/** The raw OpenLineage events of a run (payloads are stored capped). */
export async function runEvents(ctx: Ctx, runId: string, limit = 200): Promise<Array<{ id: string; eventType: string | null; eventTime: string; producer: string; payload: unknown }>> {
  const E = dataobsEvents;
  const list = await ctx.db.select().from(E).where(eq(E.runId, runId)).orderBy(E.eventTime, E.id).limit(limit);
  return list.map((e) => ({ id: String(e.id), eventType: e.eventType, eventTime: e.eventTime.toISOString(), producer: e.producer, payload: e.payload }));
}

export { quantile };
