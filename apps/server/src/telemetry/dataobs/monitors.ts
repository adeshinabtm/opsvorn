// Data monitors: evaluate job (failed, late, duration) and dataset (freshness, volume, schema,
// tests, column thresholds) rules per entity, keep one open issue per entity and rule, and page
// through Vigil alerts (createAlert → escalation policies) and notification channels.
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { DB } from '../../db/client';
import { dataobsAssertions, dataobsDatasets, dataobsDatasetVersions, dataobsIssues, dataobsJobs, dataobsMonitors, dataobsSchemaChanges } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import {
  DATA_MONITOR_TYPE_INFO,
  compare,
  datasetShortName,
  globMatch,
  type ColumnMetricName,
  type DataMonitorConfig,
  type DataMonitorTarget,
  type DataMonitorPreview,
  type DataMonitorType,
  type DataSeverity,
} from '../../shared/dataobs';
import { schemaChangeText } from './emit';
import { datasetNode, impactOf, jobNode } from './lineage';
import { DAY, HOUR, MINUTE, fmtCount, fmtDuration, normalizeCron, prevCronTick, robustBand, toDate } from './util';

export type MonitorRow = typeof dataobsMonitors.$inferSelect;
export type IssueRow = typeof dataobsIssues.$inferSelect;
type JobRow = typeof dataobsJobs.$inferSelect;
type DatasetRow = typeof dataobsDatasets.$inferSelect;

/** Synthetic pipeline runs count once nothing happened in their tree for this long. */
const SETTLE_MS = 5 * MINUTE;
const MAX_ENTITIES = 2000;

export interface Entity {
  kind: 'job' | 'dataset';
  id: string;
  name: string;
  owner: string;
}

export interface Finding {
  /** pending: keep whatever state the entity is in (e.g. a retry is running). */
  status: 'alert' | 'ok' | 'no_data' | 'pending';
  summary?: string;
  details?: string;
  severity?: DataSeverity;
  count?: number;
}

const rowsOf = <T>(res: unknown): T[] => ((res as { rows?: T[] }).rows ?? []) as T[];
const ok: Finding = { status: 'ok' };
const noData: Finding = { status: 'no_data' };
const pending: Finding = { status: 'pending' };

export const entityUrl = (e: { kind: string; id: string }) =>
  e.kind === 'job' || e.kind === 'dataset' ? `/data-observability/${e.kind}s/${e.id}` : `/data-observability/warehouses?check=${e.id}`;

export function issueKey(monitorId: string, e: { kind: string; id: string }, type: string): string {
  return `dataobs:${e.kind}:${e.id}:${type}:${monitorId.slice(0, 8)}`;
}

// ------------------------------------------------------------------------------------------ data loading

export interface RunLite {
  id: string;
  runId: string;
  jobId: string;
  state: string;
  startedAt: Date | null;
  endedAt: Date | null;
  durationMs: number | null;
  attempt: number;
  errorMessage: string | null;
  synthetic: boolean;
  lastEventAt: Date;
}

/** The newest `perJob` runs of each job, newest first. */
export async function recentRuns(db: DB, jobIds: string[], perJob: number): Promise<Map<string, RunLite[]>> {
  const out = new Map<string, RunLite[]>();
  for (let i = 0; i < jobIds.length; i += 500) {
    const chunk = jobIds.slice(i, i + 500);
    const res = await db.execute(sql`
      SELECT id, run_id, job_id, state, started_at, ended_at, duration_ms, attempt, error_message, synthetic, last_event_at
      FROM (
        SELECT r.id, r.run_id, r.job_id, r.state, r.started_at, r.ended_at, r.duration_ms, r.attempt, r.error_message, r.synthetic, r.last_event_at,
          row_number() OVER (PARTITION BY r.job_id ORDER BY r.started_at DESC NULLS LAST, r.attempt DESC, r.created_at DESC) AS rn
        FROM dataobs_runs r
        WHERE r.job_id IN (${sql.join(
          chunk.map((id) => sql`${id}`),
          sql`, `,
        )})
      ) x
      WHERE rn <= ${perJob}
      ORDER BY job_id, rn`);
    for (const r of rowsOf<Record<string, unknown>>(res)) {
      const jobId = String(r.job_id);
      const list = out.get(jobId) ?? [];
      list.push({
        id: String(r.id),
        runId: String(r.run_id),
        jobId,
        state: String(r.state),
        startedAt: toDate(r.started_at),
        endedAt: toDate(r.ended_at),
        durationMs: r.duration_ms === null || r.duration_ms === undefined ? null : Number(r.duration_ms),
        attempt: Number(r.attempt ?? 1),
        errorMessage: (r.error_message as string | null) ?? null,
        synthetic: r.synthetic === true || r.synthetic === 't',
        lastEventAt: toDate(r.last_event_at) ?? new Date(0),
      });
      out.set(jobId, list);
    }
  }
  return out;
}

interface VersionLite {
  at: Date;
  rowCount: number | null;
  source: string;
  columnMetrics: Record<string, Record<string, number | null>>;
}

async function recentVersions(db: DB, datasetIds: string[], perDataset: number, withRows: boolean): Promise<Map<string, VersionLite[]>> {
  const out = new Map<string, VersionLite[]>();
  for (let i = 0; i < datasetIds.length; i += 500) {
    const chunk = datasetIds.slice(i, i + 500);
    const filter = withRows ? sql`AND v.row_count IS NOT NULL AND v.source <> 'profile'` : sql`AND v.column_metrics <> '{}'::jsonb`;
    const res = await db.execute(sql`
      SELECT dataset_id, at, row_count, source, column_metrics FROM (
        SELECT v.dataset_id, v.at, v.row_count, v.source, v.column_metrics,
          row_number() OVER (PARTITION BY v.dataset_id ORDER BY v.at DESC, v.id DESC) AS rn
        FROM dataobs_dataset_versions v
        WHERE v.dataset_id IN (${sql.join(
          chunk.map((id) => sql`${id}`),
          sql`, `,
        )}) ${filter}
      ) x
      WHERE rn <= ${perDataset}
      ORDER BY dataset_id, rn`);
    for (const r of rowsOf<Record<string, unknown>>(res)) {
      const id = String(r.dataset_id);
      const list = out.get(id) ?? [];
      const cm = typeof r.column_metrics === 'string' ? (JSON.parse(r.column_metrics) as VersionLite['columnMetrics']) : ((r.column_metrics ?? {}) as VersionLite['columnMetrics']);
      list.push({
        at: toDate(r.at) ?? new Date(0),
        rowCount: r.row_count === null || r.row_count === undefined ? null : Number(r.row_count),
        source: String(r.source),
        columnMetrics: cm,
      });
      out.set(id, list);
    }
  }
  return out;
}

/** Jobs a monitor applies to (optionally only those in `only`). */
export async function targetJobs(db: DB, target: DataMonitorTarget, only?: Set<string> | null): Promise<JobRow[]> {
  const conds = [];
  if (target.ids?.length) conds.push(inArray(dataobsJobs.id, target.ids));
  if (only) conds.push(inArray(dataobsJobs.id, [...only]));
  if (target.integration) conds.push(eq(dataobsJobs.integration, target.integration));
  if (target.topLevelOnly) conds.push(isNull(dataobsJobs.parentJobId));
  if (only && !only.size) return [];
  const list = await db
    .select()
    .from(dataobsJobs)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(dataobsJobs.name)
    .limit(MAX_ENTITIES * 2);
  return list.filter((j) => matches(target.pattern, j.namespace, j.name)).slice(0, MAX_ENTITIES);
}

export async function targetDatasets(db: DB, target: DataMonitorTarget, only?: Set<string> | null): Promise<DatasetRow[]> {
  const conds = [];
  if (target.ids?.length) conds.push(inArray(dataobsDatasets.id, target.ids));
  if (only) conds.push(inArray(dataobsDatasets.id, [...only]));
  if (only && !only.size) return [];
  const list = await db
    .select()
    .from(dataobsDatasets)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(dataobsDatasets.name)
    .limit(MAX_ENTITIES * 2);
  return list.filter((d) => matches(target.pattern, d.namespace, d.name)).slice(0, MAX_ENTITIES);
}

function matches(pattern: string | undefined, namespace: string, name: string): boolean {
  const p = (pattern ?? '').trim();
  if (!p) return true;
  return globMatch(p, name) || globMatch(p, `${namespace}/${name}`) || globMatch(p, datasetShortName(name));
}

// ------------------------------------------------------------------------------------------ rules

/** A run whose outcome may still change (running, or a synthetic pipeline that is still settling). */
const unsettled = (r: RunLite, now: number) => r.state === 'running' || (r.synthetic && now - r.lastEventAt.getTime() < SETTLE_MS);
const isFailure = (s: string) => s === 'failed' || s === 'aborted';

export function jobFailedFinding(job: JobRow, runs: RunLite[], cfg: DataMonitorConfig, now: number): Finding {
  const newest = runs[0];
  if (!newest) return noData;
  // A retry is running: wait for its outcome instead of paging on the previous attempt.
  if (newest.state === 'running' && newest.attempt > 1) return pending;
  const terminal = runs.filter((r) => !unsettled(r, now) && r.state !== 'other');
  if (!terminal.length) return newest.state === 'running' ? pending : noData;
  const need = Math.max(1, Math.trunc(cfg.consecutive ?? 1));
  let streak = 0;
  for (const r of terminal) {
    if (!isFailure(r.state)) break;
    streak++;
  }
  if (streak < need) return ok;
  const last = terminal[0]!;
  const when = last.endedAt ?? last.startedAt;
  return {
    status: 'alert',
    summary: streak > 1 ? `Data job ${job.name} failed ${streak} runs in a row` : `Data job ${job.name} ${last.state === 'aborted' ? 'was aborted' : 'failed'}`,
    details: [
      `The ${streak > 1 ? 'last ' + streak + ' runs' : 'last run'} of ${job.name} (${job.integration}) ${streak > 1 ? 'failed' : last.state === 'aborted' ? 'was aborted' : 'failed'}${when ? ` at ${when.toISOString()}` : ''}${last.attempt > 1 ? ` on attempt ${last.attempt}` : ''}.`,
      last.errorMessage ? `Error: ${last.errorMessage.split('\n').slice(0, 6).join('\n').slice(0, 1500)}` : '',
      `Run: /data-observability/runs/${last.id}`,
    ]
      .filter(Boolean)
      .join('\n'),
    count: streak,
  };
}

export function jobLateFinding(job: JobRow, runs: RunLite[], cfg: DataMonitorConfig, now: number): Finding {
  const grace = Math.max(0, cfg.graceMinutes ?? 30) * MINUTE;
  const sla = cfg.slaMinutes ?? job.slaMinutes ?? null;
  const firstSeen = Math.min(job.createdAt.getTime(), ...runs.map((r) => r.startedAt?.getTime() ?? Infinity));
  const cronExpr = (cfg.cron ?? '').trim() || job.schedule || '';
  const cron = normalizeCron(cronExpr);
  const tz = cfg.timezone || null;
  if (cron) {
    const tick = prevCronTick(cron, new Date(now - grace), tz);
    if (!tick) return noData;
    if (tick.getTime() >= firstSeen) {
      const started = runs.find((r) => r.startedAt && r.startedAt.getTime() >= tick.getTime() - MINUTE);
      if (!started) {
        const lastStart = runs.find((r) => r.startedAt)?.startedAt ?? null;
        return {
          status: 'alert',
          summary: `Data job ${job.name} is late`,
          details: [
            `Expected a run at ${tick.toISOString()} (schedule \`${cronExpr}\`${tz ? `, ${tz}` : ''}); none started within ${fmtDuration(grace)}.`,
            lastStart ? `Last run started at ${lastStart.toISOString()} (${fmtDuration(now - lastStart.getTime())} ago).` : 'No run has been seen yet.',
          ].join('\n'),
        };
      }
    }
    if (sla && sla > 0) {
      const slaTick = prevCronTick(cron, new Date(now - sla * MINUTE), tz);
      if (slaTick && slaTick.getTime() >= firstSeen) {
        const deadline = slaTick.getTime() + sla * MINUTE;
        const candidates = runs.filter((r) => r.startedAt && r.startedAt.getTime() >= slaTick.getTime() - MINUTE);
        const met = candidates.some((r) => r.state === 'success' && r.endedAt && r.endedAt.getTime() <= deadline);
        if (!met && candidates.length) {
          const r = candidates[candidates.length - 1]!;
          return {
            status: 'alert',
            summary: `Data job ${job.name} missed its ${fmtDuration(sla * MINUTE)} SLA`,
            details: `The run scheduled for ${slaTick.toISOString()} had to finish by ${new Date(deadline).toISOString()}; it is ${r.state === 'running' ? 'still running' : r.state === 'success' ? `finished at ${r.endedAt?.toISOString()}` : r.state}.\nRun: /data-observability/runs/${r.id}`,
          };
        }
      }
    }
    return ok;
  }
  const every = cfg.expectedEveryMinutes ?? job.expectedEveryMinutes ?? null;
  if (every && every > 0) {
    const lastStart = runs.find((r) => r.startedAt)?.startedAt?.getTime() ?? null;
    const since = lastStart ?? firstSeen;
    if (now - since > every * MINUTE + grace) {
      return {
        status: 'alert',
        summary: `Data job ${job.name} is late`,
        details: `${lastStart ? `No run started in ${fmtDuration(now - since)}` : 'No run has been seen yet'}; expected one every ${fmtDuration(every * MINUTE)} (plus ${fmtDuration(grace)} grace).`,
      };
    }
    return ok;
  }
  return noData;
}

export function jobDurationFinding(job: JobRow, runs: RunLite[], cfg: DataMonitorConfig, now: number): Finding {
  const k = cfg.sensitivity ?? 3;
  const minRuns = Math.max(2, cfg.minRuns ?? 5);
  const window = Math.max(minRuns, cfg.window ?? 30);
  const dir = cfg.direction ?? 'above';
  const newest = runs[0];
  if (!newest) return noData;
  const running = newest.state === 'running' && newest.startedAt ? newest : null;
  const subject = running ?? runs.find((r) => r.state === 'success' && r.durationMs !== null && !unsettled(r, now));
  if (!subject) return noData;
  const history = runs
    .filter((r) => r !== subject && r.state === 'success' && r.durationMs !== null && !unsettled(r, now))
    .slice(0, window)
    .map((r) => r.durationMs!);
  if (history.length < minRuns) return noData;
  const band = robustBand(history, k, 0.1, 30_000)!;
  const usual = `usually ${fmtDuration(band.median)}, expected ${fmtDuration(Math.max(0, band.lower))}–${fmtDuration(band.upper)} from the last ${history.length} successful runs`;
  if (running) {
    const elapsed = now - running.startedAt!.getTime();
    if (dir !== 'below' && elapsed > band.upper) {
      return {
        status: 'alert',
        summary: `Data job ${job.name} is running much longer than usual`,
        details: `Running for ${fmtDuration(elapsed)} (${usual}).\nRun: /data-observability/runs/${running.id}`,
      };
    }
    return pending;
  }
  const d = subject.durationMs!;
  if (dir !== 'below' && d > band.upper) {
    return { status: 'alert', summary: `Data job ${job.name} took ${fmtDuration(d)}, much longer than usual`, details: `The last run took ${fmtDuration(d)} (${usual}).\nRun: /data-observability/runs/${subject.id}` };
  }
  if (dir !== 'above' && d < band.lower) {
    return { status: 'alert', summary: `Data job ${job.name} finished in ${fmtDuration(d)}, much faster than usual`, details: `The last run took ${fmtDuration(d)} (${usual}). Did it process all its input?\nRun: /data-observability/runs/${subject.id}` };
  }
  return ok;
}

export function freshnessFinding(d: DatasetRow, cfg: DataMonitorConfig, now: number): Finding {
  if (!d.lastUpdatedAt) return noData;
  const maxMs = Math.max(0.05, cfg.maxHours ?? 24) * HOUR;
  const age = now - d.lastUpdatedAt.getTime();
  if (age <= maxMs) return ok;
  return {
    status: 'alert',
    summary: `${datasetShortName(d.name)} has not been updated for ${fmtDuration(age)}`,
    details: `Dataset ${d.namespace}/${d.name} was last written at ${d.lastUpdatedAt.toISOString()}; it should be updated at least every ${fmtDuration(maxMs)}.`,
  };
}

export function volumeFinding(d: DatasetRow, versions: VersionLite[], cfg: DataMonitorConfig): Finding {
  const latest = versions[0];
  if (!latest || latest.rowCount === null) return noData;
  const rows = latest.rowCount;
  const dir = cfg.direction ?? 'both';
  const problems: string[] = [];
  if (cfg.minRows !== undefined && cfg.minRows !== null && rows < cfg.minRows) problems.push(`below the minimum of ${fmtCount(cfg.minRows)}`);
  if (cfg.maxRows !== undefined && cfg.maxRows !== null && rows > cfg.maxRows) problems.push(`above the maximum of ${fmtCount(cfg.maxRows)}`);
  const minRuns = Math.max(2, cfg.minRuns ?? 7);
  const history = versions
    .slice(1, 1 + Math.max(minRuns, cfg.window ?? 30))
    .map((v) => v.rowCount)
    .filter((v): v is number => v !== null);
  let usual = '';
  if (history.length >= minRuns) {
    const band = robustBand(history, cfg.sensitivity ?? 3, 0.1, 10)!;
    usual = `usually ${fmtCount(band.median)}, expected ${fmtCount(Math.max(0, band.lower))}–${fmtCount(band.upper)}`;
    if (dir !== 'below' && rows > band.upper) problems.push(`far above normal (${usual})`);
    if (dir !== 'above' && rows < band.lower) problems.push(`far below normal (${usual})`);
  } else if (!problems.length) {
    return cfg.minRows !== undefined || cfg.maxRows !== undefined ? ok : noData;
  }
  if (!problems.length) return ok;
  return {
    status: 'alert',
    summary: `${datasetShortName(d.name)}: ${fmtCount(rows)} rows written, ${problems[0]!.replace(/ \(.*\)$/, '')}`,
    details: `The write at ${latest.at.toISOString()} produced ${fmtCount(rows)} rows of ${d.namespace}/${d.name}: ${problems.join('; ')}.`,
  };
}

type SchemaChangeRow = typeof dataobsSchemaChanges.$inferSelect;

export function schemaFinding(d: DatasetRow, changes: SchemaChangeRow[], cfg: DataMonitorConfig, severity: DataSeverity): Finding {
  const relevant = cfg.includeAdditive ? changes : changes.filter((c) => c.breaking);
  if (!relevant.length) return ok;
  const breaking = relevant.some((c) => c.breaking);
  return {
    status: 'alert',
    severity: breaking ? severity : 'info',
    summary: `${breaking ? 'Breaking schema change' : 'Schema change'} on ${datasetShortName(d.name)}`,
    details: relevant
      .slice(0, 5)
      .map((c) => `v${c.fromVersion} → v${c.toVersion} at ${c.at.toISOString()}${c.runId ? ` (run ${c.runId})` : ''}\n${schemaChangeText(c)}`)
      .join('\n\n'),
    count: relevant.length,
  };
}

type AssertionRow = typeof dataobsAssertions.$inferSelect;

export function testsFinding(d: DatasetRow, assertions: AssertionRow[], cfg: DataMonitorConfig): Finding {
  const latest = new Map<string, AssertionRow>();
  for (const a of assertions) {
    if (cfg.testPattern && !globMatch(cfg.testPattern, a.name)) continue;
    const key = `${a.name}\u0000${a.column ?? ''}`;
    if (!latest.has(key)) latest.set(key, a);
  }
  if (!latest.size) return noData;
  const bad = [...latest.values()].filter((a) => a.status === 'fail' || a.status === 'error' || (cfg.includeWarnings && a.status === 'warn'));
  if (!bad.length) return ok;
  const warnOnly = bad.every((a) => a.status === 'warn');
  return {
    status: 'alert',
    summary:
      bad.length === 1
        ? `Test ${bad[0]!.name} ${warnOnly ? 'warned' : 'failed'} on ${datasetShortName(d.name)}`
        : `${bad.length} tests ${warnOnly ? 'warning' : 'failing'} on ${datasetShortName(d.name)}`,
    details: bad
      .slice(0, 15)
      .map((a) => `• ${a.name}${a.column ? ` (${a.column})` : ''}: ${a.status}${a.failures !== null ? `, ${fmtCount(a.failures)} failing rows` : ''}${a.message ? ` – ${a.message.slice(0, 300)}` : ''}`)
      .join('\n'),
    count: bad.length,
  };
}

/** A column metric from a columnMetrics facet entry (rates are percentages). */
export function columnMetricValue(m: Record<string, number | null>, metric: ColumnMetricName, rowCount: number | null): number | null {
  const count = m.count ?? rowCount;
  switch (metric) {
    case 'null_count':
      return m.nullCount ?? null;
    case 'null_rate':
      return m.nullCount !== undefined && m.nullCount !== null && count ? (m.nullCount / count) * 100 : null;
    case 'distinct_count':
      return m.distinctCount ?? null;
    case 'uniqueness':
      return m.distinctCount !== undefined && m.distinctCount !== null && count ? (m.distinctCount / count) * 100 : null;
    case 'min':
      return m.min ?? null;
    case 'max':
      return m.max ?? null;
  }
}

export function columnFinding(d: DatasetRow, versions: VersionLite[], cfg: DataMonitorConfig): Finding {
  const latest = versions[0];
  if (!latest) return noData;
  const metric = cfg.metric ?? 'null_rate';
  const op = cfg.op ?? '>';
  const threshold = cfg.threshold ?? 0;
  const want = (cfg.column ?? '').trim().toLowerCase();
  const cols = Object.entries(latest.columnMetrics).filter(([c]) => !want || c.toLowerCase() === want);
  const bad: string[] = [];
  let seen = 0;
  for (const [col, m] of cols) {
    const v = columnMetricValue(m, metric, latest.rowCount ?? d.rowCount);
    if (v === null) continue;
    seen++;
    if (compare(v, op, threshold)) {
      const shown = Number(v.toFixed(2));
      bad.push(`${col} = ${Number.isInteger(shown) ? fmtCount(shown) : shown.toFixed(2)}${metric === 'null_rate' || metric === 'uniqueness' ? '%' : ''}`);
    }
  }
  if (!seen) return noData;
  if (!bad.length) return ok;
  return {
    status: 'alert',
    summary: `${metric.replace('_', ' ')} of ${datasetShortName(d.name)}.${bad[0]!.split(' = ')[0]} is ${bad[0]!.split(' = ')[1]} (${op} ${threshold})`,
    details: `Measured at ${latest.at.toISOString()} on ${d.namespace}/${d.name}: ${bad.join(', ')} (rule: ${metric} ${op} ${threshold}).`,
    count: bad.length,
  };
}

// ------------------------------------------------------------------------------------------ evaluation

export interface EvalOptions {
  now?: number;
  monitorIds?: string[];
  /** Only these jobs / datasets (event-driven evaluation after ingest); omit for everything. */
  jobs?: Iterable<string> | null;
  datasets?: Iterable<string> | null;
}

export interface EvalSummary {
  monitors: number;
  opened: number;
  resolved: number;
}

/** Evaluates data monitors (all enabled ones, or `monitorIds`), opening and resolving issues. */
export async function evaluateMonitors(ctx: Ctx, opts: EvalOptions = {}): Promise<EvalSummary> {
  return ctx.mutex.run('dataobs:monitors', async () => {
    const now = opts.now ?? Date.now();
    const conds = [eq(dataobsMonitors.enabled, true)];
    if (opts.monitorIds) conds.push(inArray(dataobsMonitors.id, opts.monitorIds.length ? opts.monitorIds : ['00000000-0000-0000-0000-000000000000']));
    const monitors = await ctx.db.select().from(dataobsMonitors).where(and(...conds));
    const jobs = opts.jobs ? new Set(opts.jobs) : null;
    const datasets = opts.datasets ? new Set(opts.datasets) : null;
    const sum: EvalSummary = { monitors: 0, opened: 0, resolved: 0 };
    for (const m of monitors) {
      const info = DATA_MONITOR_TYPE_INFO[m.type as DataMonitorType];
      if (!info) continue;
      const only = info.kind === 'job' ? jobs : datasets;
      if ((jobs || datasets) && (!only || !only.size)) continue;
      try {
        const res = await evaluateMonitor(ctx, m, now, only);
        sum.monitors++;
        sum.opened += res.opened;
        sum.resolved += res.resolved;
      } catch (err) {
        ctx.log.warn(`dataobs: monitor "${m.name}" failed`, { error: errorMessage(err) });
        await ctx.db
          .update(dataobsMonitors)
          .set({ lastEvaluatedAt: new Date(now), stateReason: `Evaluation failed: ${errorMessage(err).slice(0, 300)}` })
          .where(eq(dataobsMonitors.id, m.id));
      }
    }
    return sum;
  });
}

async function findingsFor(ctx: Ctx, m: MonitorRow, now: number, only: Set<string> | null): Promise<Array<{ entity: Entity; finding: Finding }>> {
  const target = m.target as unknown as DataMonitorTarget;
  const cfg = m.config as DataMonitorConfig;
  const type = m.type as DataMonitorType;
  const out: Array<{ entity: Entity; finding: Finding }> = [];
  if (DATA_MONITOR_TYPE_INFO[type].kind === 'job') {
    const jobs = await targetJobs(ctx.db, { ...target, kind: 'job' }, only);
    if (!jobs.length) return out;
    const per = type === 'job_duration' ? Math.min(200, Math.max(cfg.window ?? 30, cfg.minRuns ?? 5) * 2 + 2) : type === 'job_late' ? 50 : Math.max(5, (cfg.consecutive ?? 1) * 2 + 2);
    const runs = await recentRuns(ctx.db, jobs.map((j) => j.id), per);
    for (const j of jobs) {
      const list = runs.get(j.id) ?? [];
      const finding = type === 'job_failed' ? jobFailedFinding(j, list, cfg, now) : type === 'job_late' ? jobLateFinding(j, list, cfg, now) : jobDurationFinding(j, list, cfg, now);
      out.push({ entity: { kind: 'job', id: j.id, name: j.name, owner: j.owner }, finding });
    }
    return out;
  }
  const datasets = await targetDatasets(ctx.db, { ...target, kind: 'dataset' }, only);
  if (!datasets.length) return out;
  const ids = datasets.map((d) => d.id);
  const entity = (d: DatasetRow): Entity => ({ kind: 'dataset', id: d.id, name: `${d.namespace}/${d.name}`, owner: d.owner });
  if (type === 'freshness') {
    for (const d of datasets) out.push({ entity: entity(d), finding: freshnessFinding(d, cfg, now) });
  } else if (type === 'volume' || type === 'column_threshold') {
    const versions = await recentVersions(ctx.db, ids, type === 'volume' ? Math.max(cfg.minRuns ?? 7, cfg.window ?? 30) + 1 : 1, type === 'volume');
    for (const d of datasets) {
      const list = versions.get(d.id) ?? [];
      out.push({ entity: entity(d), finding: type === 'volume' ? volumeFinding(d, list, cfg) : columnFinding(d, list, cfg) });
    }
  } else {
    // Event-like rules only consider what happened since the last time their issue was resolved.
    const resolvedAt = await lastResolved(ctx, m.id);
    const windowStart = type === 'schema_change' ? now - Math.max(0.1, cfg.autoResolveHours ?? 24) * HOUR : now - 30 * DAY;
    const since = (d: DatasetRow) => Math.max(windowStart, resolvedAt.get(issueKey(m.id, { kind: 'dataset', id: d.id }, type)) ?? 0);
    const minSince = new Date(Math.min(...datasets.map(since)));
    if (type === 'schema_change') {
      const changes = await ctx.db
        .select()
        .from(dataobsSchemaChanges)
        .where(and(inArray(dataobsSchemaChanges.datasetId, ids), gt(dataobsSchemaChanges.at, minSince)))
        .orderBy(desc(dataobsSchemaChanges.at))
        .limit(5000);
      for (const d of datasets) {
        const s = since(d);
        out.push({ entity: entity(d), finding: schemaFinding(d, changes.filter((c) => c.datasetId === d.id && c.at.getTime() > s), cfg, m.severity as DataSeverity) });
      }
    } else {
      const list = await ctx.db
        .select()
        .from(dataobsAssertions)
        .where(and(inArray(dataobsAssertions.datasetId, ids), gt(dataobsAssertions.at, minSince)))
        .orderBy(desc(dataobsAssertions.at), desc(dataobsAssertions.id))
        .limit(20_000);
      for (const d of datasets) {
        const s = since(d);
        out.push({ entity: entity(d), finding: testsFinding(d, list.filter((a) => a.datasetId === d.id && a.at.getTime() > s), cfg) });
      }
    }
  }
  return out;
}

/** Dry run: what a monitor (saved or not) would report right now, without opening issues or paging. */
export async function previewMonitor(ctx: Ctx, m: Pick<MonitorRow, 'id' | 'name' | 'type' | 'target' | 'config' | 'severity'>, now = Date.now(), limit = 50): Promise<DataMonitorPreview> {
  const findings = await findingsFor(ctx, { ...m, channelIds: [], serviceId: null } as unknown as MonitorRow, now, null);
  const rank = { alert: 0, pending: 1, no_data: 2, ok: 3 } as const;
  const sorted = [...findings].sort((a, b) => rank[a.finding.status] - rank[b.finding.status] || a.entity.name.localeCompare(b.entity.name));
  return {
    matched: findings.length,
    alerting: findings.filter((f) => f.finding.status === 'alert').length,
    ok: findings.filter((f) => f.finding.status === 'ok').length,
    noData: findings.filter((f) => f.finding.status === 'no_data').length,
    results: sorted.slice(0, limit).map((f) => ({
      kind: f.entity.kind,
      id: f.entity.id,
      name: f.entity.name,
      status: f.finding.status,
      summary: f.finding.status === 'alert' ? (f.finding.summary ?? '') : f.finding.status === 'ok' ? 'OK' : f.finding.status === 'pending' ? 'Waiting (a run is in progress)' : 'Not enough data yet',
      severity: f.finding.severity ?? (m.severity as DataSeverity),
    })),
  };
}

async function lastResolved(ctx: Ctx, monitorId: string): Promise<Map<string, number>> {
  const list = await ctx.db
    .select({ dedupKey: dataobsIssues.dedupKey, at: sql<string | Date>`max(${dataobsIssues.resolvedAt})` })
    .from(dataobsIssues)
    .where(and(eq(dataobsIssues.monitorId, monitorId), eq(dataobsIssues.status, 'resolved')))
    .groupBy(dataobsIssues.dedupKey);
  return new Map(list.map((r) => [r.dedupKey, toDate(r.at)?.getTime() ?? 0]));
}

export async function evaluateMonitor(ctx: Ctx, m: MonitorRow, now: number, only: Set<string> | null = null): Promise<{ opened: number; resolved: number }> {
  const findings = await findingsFor(ctx, m, now, only);
  const open = await ctx.db
    .select()
    .from(dataobsIssues)
    .where(and(eq(dataobsIssues.monitorId, m.id), eq(dataobsIssues.status, 'open')));
  const openByKey = new Map(open.map((i) => [i.dedupKey, i]));
  let opened = 0;
  let resolved = 0;
  for (const { entity, finding } of findings) {
    const key = issueKey(m.id, entity, m.type);
    const existing = openByKey.get(key);
    if (finding.status === 'alert') {
      if (existing) {
        await ctx.db
          .update(dataobsIssues)
          .set({
            summary: finding.summary!.slice(0, 500),
            details: finding.details ?? '',
            severity: finding.severity ?? m.severity,
            count: finding.count ?? existing.count,
            lastSeenAt: new Date(now),
          })
          .where(eq(dataobsIssues.id, existing.id));
      } else if (await openIssue(ctx, { monitor: m, entity, finding, dedupKey: key, now })) {
        opened++;
      }
    } else if (finding.status === 'ok' && existing) {
      await resolveIssue(ctx, existing, 'condition cleared', m.channelIds);
      resolved++;
    }
  }
  // Issues of entities that left the target (deleted, renamed pattern) are resolved by a full pass.
  if (!only) {
    const live = new Set(findings.map((f) => issueKey(m.id, f.entity, m.type)));
    for (const i of open) {
      if (live.has(i.dedupKey)) continue;
      await resolveIssue(ctx, i, 'no longer monitored', m.channelIds);
      resolved++;
    }
  }
  const [{ n } = { n: 0 }] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(dataobsIssues)
    .where(and(eq(dataobsIssues.monitorId, m.id), eq(dataobsIssues.status, 'open')));
  const alerting = findings.filter((f) => f.finding.status === 'alert');
  const withData = findings.filter((f) => f.finding.status !== 'no_data').length;
  const kind = DATA_MONITOR_TYPE_INFO[m.type as DataMonitorType].kind;
  let state: string;
  let reason: string;
  if (n > 0) {
    state = 'alert';
    reason = alerting[0]?.finding.summary ?? `${n} open issue${n === 1 ? '' : 's'}`;
    if (n > 1) reason = `${n} open issues – ${reason}`;
  } else if (only) {
    state = m.state === 'no_data' && !withData ? 'no_data' : 'ok';
    reason = state === 'ok' ? `OK (${findings.length} ${kind}${findings.length === 1 ? '' : 's'} checked after new events)` : m.stateReason;
  } else if (!findings.length) {
    state = 'no_data';
    reason = `No matching ${kind}s yet`;
  } else if (!withData) {
    state = 'no_data';
    reason = `Not enough data yet for ${findings.length} ${kind}${findings.length === 1 ? '' : 's'}`;
  } else {
    state = 'ok';
    reason = `${withData} ${kind}${withData === 1 ? '' : 's'} OK${withData < findings.length ? `, ${findings.length - withData} without enough data` : ''}`;
  }
  await ctx.db
    .update(dataobsMonitors)
    .set({ state, stateReason: reason.slice(0, 500), lastEvaluatedAt: new Date(now), ...(opened ? { lastTriggeredAt: new Date(now) } : {}) })
    .where(eq(dataobsMonitors.id, m.id));
  return { opened, resolved };
}

// ------------------------------------------------------------------------------------------ issues and paging

export interface OpenIssueInput {
  monitor?: MonitorRow;
  check?: { id: string; name: string; severity: string; serviceId: string | null; channelIds: string[]; datasetId: string | null };
  entity: Entity | { kind: 'check'; id: string; name: string; owner: string };
  finding: Finding;
  dedupKey: string;
  now: number;
  type?: string;
}

/** Opens an issue (computing downstream impact) and pages; false when one was already open. */
export async function openIssue(ctx: Ctx, input: OpenIssueInput): Promise<boolean> {
  const { monitor, check, entity, finding } = input;
  const serviceId = monitor?.serviceId ?? check?.serviceId ?? null;
  const channelIds = monitor?.channelIds ?? check?.channelIds ?? [];
  const severity = (finding.severity ?? monitor?.severity ?? check?.severity ?? 'warning') as DataSeverity;
  const impactNode = entity.kind === 'job' ? jobNode(entity.id) : entity.kind === 'dataset' ? datasetNode(entity.id) : check?.datasetId ? datasetNode(check.datasetId) : null;
  let impact: { datasets: number; jobs: number; owners: string[] } | null = null;
  let impactText = '';
  if (impactNode) {
    try {
      const res = await impactOf(ctx, impactNode, { maxDepth: 10, maxNodes: 200 });
      if (res) {
        const owners = [...new Set([...entity.owner.split(','), ...res.owners].map((o) => o.trim()).filter(Boolean))].sort();
        impact = { datasets: res.datasets.length, jobs: res.jobs.length, owners };
        if (res.datasets.length || res.jobs.length) {
          const names = res.datasets.slice(0, 8).map((d) => d.label);
          impactText = `Downstream impact: ${res.datasets.length} dataset${res.datasets.length === 1 ? '' : 's'} and ${res.jobs.length} job${res.jobs.length === 1 ? '' : 's'}${res.truncated ? ' (or more)' : ''}${names.length ? ` – ${names.join(', ')}${res.datasets.length > names.length ? ', …' : ''}` : ''}.`;
        }
      }
    } catch (err) {
      ctx.log.warn('dataobs: impact analysis failed', { error: errorMessage(err) });
    }
  }
  if (!impact && entity.owner) impact = { datasets: 0, jobs: 0, owners: [entity.owner] };
  const url = entityUrl(entity);
  const details = [
    finding.details ?? '',
    impactText,
    impact?.owners.length ? `Owners: ${impact.owners.join(', ')}` : '',
    `${monitor ? `Monitor: ${monitor.name}` : check ? `Warehouse check: ${check.name}` : ''}`,
    `Open in Opsvorn: ${ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  const [issue] = await ctx.db
    .insert(dataobsIssues)
    .values({
      monitorId: monitor?.id ?? null,
      checkId: check?.id ?? null,
      dedupKey: input.dedupKey,
      type: input.type ?? monitor?.type ?? 'check',
      entityKind: entity.kind,
      entityId: entity.id,
      entityName: entity.name.slice(0, 500),
      severity,
      summary: (finding.summary ?? 'Data issue').slice(0, 500),
      details,
      impact,
      serviceId,
      count: finding.count ?? 1,
      openedAt: new Date(input.now),
      lastSeenAt: new Date(input.now),
    })
    .onConflictDoNothing()
    .returning();
  if (!issue) return false;
  const meta = {
    dataobs: { issueId: issue.id, monitorId: monitor?.id ?? null, checkId: check?.id ?? null, type: issue.type, entityKind: entity.kind, entityId: entity.id, entityName: entity.name },
    exploreUrl: url,
    owners: impact?.owners ?? [],
    impact,
  };
  if (serviceId) {
    try {
      const { alert } = await createAlert(ctx, { serviceId, summary: issue.summary, details, severity, source: 'dataobs', dedupKey: issue.dedupKey, meta });
      await ctx.db.update(dataobsIssues).set({ alertId: alert.id }).where(eq(dataobsIssues.id, issue.id));
    } catch (err) {
      ctx.log.warn('dataobs: paging failed', { error: errorMessage(err) });
    }
  }
  if (channelIds.length) {
    const msg = noticeMessage(ctx, { title: issue.summary, text: finding.details ?? '', url, state: 'triggered', severity, dedupKey: issue.dedupKey, data: meta });
    void notifyChannels(ctx, channelIds, msg).catch((err) => ctx.log.warn('dataobs: notifying channels failed', { error: errorMessage(err) }));
  }
  return true;
}

/** Resolves an open issue and the alert it raised. */
export async function resolveIssue(ctx: Ctx, issue: IssueRow, reason: string, channelIds: string[] = []): Promise<boolean> {
  const [row] = await ctx.db
    .update(dataobsIssues)
    .set({ status: 'resolved', resolvedAt: new Date() })
    .where(and(eq(dataobsIssues.id, issue.id), eq(dataobsIssues.status, 'open')))
    .returning({ id: dataobsIssues.id });
  if (!row) return false;
  if (issue.serviceId) {
    try {
      await resolveServiceAlerts(ctx, issue.serviceId, issue.dedupKey, `Data observability (${reason})`);
    } catch (err) {
      ctx.log.warn('dataobs: resolving alert failed', { error: errorMessage(err) });
    }
  }
  if (channelIds.length) {
    const url = entityUrl({ kind: issue.entityKind, id: issue.entityId ?? '' });
    const msg = noticeMessage(ctx, { title: `Resolved: ${issue.summary}`, text: `Resolved (${reason}).`, url, state: 'resolved', severity: issue.severity as DataSeverity, dedupKey: issue.dedupKey });
    void notifyChannels(ctx, channelIds, msg).catch((err) => ctx.log.warn('dataobs: notifying channels failed', { error: errorMessage(err) }));
  }
  return true;
}

/** Resolves every open issue of a monitor (deleted or disabled). */
export async function resolveMonitorIssues(ctx: Ctx, monitorId: string, reason: string): Promise<number> {
  const open = await ctx.db
    .select()
    .from(dataobsIssues)
    .where(and(eq(dataobsIssues.monitorId, monitorId), eq(dataobsIssues.status, 'open')));
  let n = 0;
  for (const i of open) if (await resolveIssue(ctx, i, reason)) n++;
  return n;
}

/** Monitors that apply to one job or dataset (for its detail page). */
export async function monitorsByEntity(ctx: Ctx, kind: 'job' | 'dataset', entity: { id: string; name: string; namespace: string; integration?: string; parentJobId?: string | null }): Promise<MonitorRow[]> {
  const list = await ctx.db.select().from(dataobsMonitors).orderBy(dataobsMonitors.name);
  return list.filter((m) => {
    const info = DATA_MONITOR_TYPE_INFO[m.type as DataMonitorType];
    if (!info || info.kind !== kind) return false;
    const t = m.target as unknown as DataMonitorTarget;
    if (t.ids?.length && !t.ids.includes(entity.id)) return false;
    if (kind === 'job' && t.integration && t.integration !== entity.integration) return false;
    if (kind === 'job' && t.topLevelOnly && entity.parentJobId) return false;
    return matches(t.pattern, entity.namespace, entity.name);
  });
}
