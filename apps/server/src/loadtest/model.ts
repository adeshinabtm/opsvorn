// Load test records: normalizing stored JSON into the shared types, sealing secrets, and the API
// shapes of tests and runs. Secret values never leave the server except inside a run's task payload.
import { CronExpressionParser } from 'cron-parser';
import { loadTestRuns, type loadTests } from '../db/schema';
import { errorMessage } from '../lib/util';
import { SECRET_MASK } from '../shared/intake';
import {
  type BreakingPoint,
  type LoadTest,
  type LoadTestConfig,
  type LoadTestNotify,
  type LoadTestOptions,
  type LoadTestSchedule,
  NOTIFY_ON,
  type RunDetail,
  ACTIVE_RUN_STATUSES,
  type RunListItem,
  type RunLive,
  type RunMode,
  type RunResult,
  type RunStatus,
  type RunSummary,
  type RunTrigger,
  testDuration,
} from '../shared/loadtest';
import { openValue, sealValue } from '../telemetry/intake/secrets';

export type TestRow = typeof loadTests.$inferSelect;
export type RunRow = typeof loadTestRuns.$inferSelect;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function stringRecord(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(v)) return out;
  for (const [k, val] of Object.entries(v)) if (val !== undefined && val !== null) out[k] = String(val);
  return out;
}

/** A stored or imported config with every field present. */
export function normalizeConfig(raw: unknown): LoadTestConfig {
  const c = isRecord(raw) ? raw : {};
  return {
    baseUrl: typeof c.baseUrl === 'string' ? c.baseUrl.trim() : '',
    variables: stringRecord(c.variables),
    scenarios: Array.isArray(c.scenarios) ? (c.scenarios as LoadTestConfig['scenarios']) : [],
    thresholds: Array.isArray(c.thresholds) ? (c.thresholds as LoadTestConfig['thresholds']) : [],
    dataFiles: Array.isArray(c.dataFiles) ? (c.dataFiles as LoadTestConfig['dataFiles']) : [],
    options: isRecord(c.options) ? (c.options as LoadTestOptions) : {},
    ...(typeof c.script === 'string' ? { script: c.script } : {}),
  };
}

export const DEFAULT_NOTIFY: LoadTestNotify = { channelIds: [], on: 'failure', page: false };

export function normalizeNotify(raw: unknown): LoadTestNotify {
  const n = isRecord(raw) ? raw : {};
  return {
    channelIds: Array.isArray(n.channelIds) ? n.channelIds.filter((x): x is string => typeof x === 'string') : [],
    on: NOTIFY_ON.includes(n.on as LoadTestNotify['on']) ? (n.on as LoadTestNotify['on']) : DEFAULT_NOTIFY.on,
    page: n.page === true,
  };
}

export function normalizeSchedule(raw: unknown): LoadTestSchedule | null {
  if (!isRecord(raw) || typeof raw.cron !== 'string' || !raw.cron.trim()) return null;
  return { enabled: raw.enabled !== false, cron: raw.cron.trim(), timezone: typeof raw.timezone === 'string' && raw.timezone ? raw.timezone : 'UTC' };
}

/** Scheduled runs are at least this far apart. */
export const MIN_SCHEDULE_GAP_MS = 5 * 60_000;

/** When an enabled schedule next fires after `from` (null when disabled or invalid). */
export function nextScheduledRun(schedule: LoadTestSchedule | null, from = new Date()): Date | null {
  if (!schedule?.enabled) return null;
  try {
    return CronExpressionParser.parse(schedule.cron, { currentDate: from, tz: schedule.timezone || 'UTC' }).next().toDate();
  } catch {
    return null;
  }
}

/** What is wrong with a schedule (null when it is fine). */
export function scheduleError(schedule: LoadTestSchedule): string | null {
  if (schedule.cron.trim().split(/\s+/).length !== 5) return 'Use a five-field cron expression (minute hour day month weekday)';
  try {
    const it = CronExpressionParser.parse(schedule.cron, { tz: schedule.timezone || 'UTC' });
    let prev = it.next().toDate().getTime();
    for (let i = 0; i < 12; i++) {
      const next = it.next().toDate().getTime();
      if (next - prev < MIN_SCHEDULE_GAP_MS) return `Scheduled load tests run at most every ${MIN_SCHEDULE_GAP_MS / 60_000} minutes`;
      prev = next;
    }
    return null;
  } catch (err) {
    return `Invalid cron expression: ${errorMessage(err)}`;
  }
}

/**
 * Seals new secret values. `incoming` maps names to new values; the mask (or an omitted name with
 * `keepMissing`) keeps the stored value; null or "" removes the secret.
 */
export function mergeSecrets(secret: string, stored: Record<string, string>, incoming: Record<string, string | null> | undefined, keepMissing = false): Record<string, string> {
  if (!incoming) return { ...stored };
  const out: Record<string, string> = keepMissing ? { ...stored } : {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === null || value === '') {
      delete out[name];
      continue;
    }
    if (value === SECRET_MASK) {
      if (stored[name] !== undefined) out[name] = stored[name]!;
      continue;
    }
    out[name] = sealValue(secret, value);
  }
  return out;
}

/** Opened secret values for a run's payload (unreadable ones are skipped). */
export function openSecrets(secret: string, stored: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, sealed] of Object.entries(stored ?? {})) {
    try {
      out[name] = openValue(secret, sealed);
    } catch {
      // A secret sealed with another server secret cannot be opened; the run sees it as missing.
    }
  }
  return out;
}

export function maskSecrets(stored: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(stored ?? {}).map((k) => [k, SECRET_MASK]));
}

export function toLoadTest(row: TestRow): LoadTest {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    tags: row.tags ?? [],
    kind: row.kind === 'script' ? 'script' : 'flow',
    serviceId: row.serviceId,
    apmService: row.apmService,
    config: normalizeConfig(row.config),
    secrets: maskSecrets(row.secrets),
    locations: row.locations ?? [],
    schedule: normalizeSchedule(row.schedule),
    notify: normalizeNotify(row.notify),
    baselineRunId: row.baselineRunId,
    nextRunAt: row.nextRunAt?.toISOString() ?? null,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Stored live state with defaults (older rows or rows written before the first progress). */
export function liveOf(run: Pick<RunRow, 'live'>): RunLive | null {
  const l = run.live as RunLive | null;
  if (!l) return null;
  return { ...l, thresholds: l.thresholds ?? [], locations: l.locations ?? {} };
}

/** The columns run lists need (no summaries, snapshots or logs). */
export const RUN_LIST_COLUMNS = {
  id: loadTestRuns.id,
  testId: loadTestRuns.testId,
  number: loadTestRuns.number,
  status: loadTestRuns.status,
  result: loadTestRuns.result,
  trigger: loadTestRuns.trigger,
  mode: loadTestRuns.mode,
  startedByName: loadTestRuns.startedByName,
  version: loadTestRuns.version,
  commit: loadTestRuns.commit,
  note: loadTestRuns.note,
  locations: loadTestRuns.locations,
  live: loadTestRuns.live,
  abortReason: loadTestRuns.abortReason,
  durationSec: loadTestRuns.durationSec,
  reqs: loadTestRuns.reqs,
  rps: loadTestRuns.rps,
  p95: loadTestRuns.p95,
  failRate: loadTestRuns.failRate,
  vusMax: loadTestRuns.vusMax,
  startedAt: loadTestRuns.startedAt,
  finishedAt: loadTestRuns.finishedAt,
  createdAt: loadTestRuns.createdAt,
};

export type ListRunRow = Pick<RunRow, keyof typeof RUN_LIST_COLUMNS>;

export function toRunListItem(run: ListRunRow, testName?: string): RunListItem {
  const active = (ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status);
  const live = active ? liveOf(run) : null;
  return {
    id: run.id,
    testId: run.testId,
    ...(testName !== undefined ? { testName } : {}),
    number: run.number,
    status: run.status as RunStatus,
    result: (run.result as RunResult) ?? null,
    trigger: run.trigger as RunTrigger,
    mode: run.mode as RunMode,
    startedByName: run.startedByName,
    version: run.version,
    commit: run.commit,
    locations: run.locations ?? [],
    createdAt: run.createdAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    durationSec: run.durationSec,
    reqs: run.reqs,
    rps: run.rps,
    p95: run.p95,
    failRate: run.failRate,
    vusMax: run.vusMax,
    abortReason: run.abortReason,
    note: run.note,
    progress: live ? { elapsed: live.elapsed, planned: live.planned, vus: live.vus, rps: live.rps, p95: live.p95, stopping: Boolean(live.stopping) } : null,
  };
}

/** The trace id prefix every request of a run carries (the first 16 hex digits of its id). */
export function traceIdPrefix(runId: string): string {
  return runId.replace(/-/g, '').slice(0, 16).toLowerCase();
}

/** APM trace search for the requests of a run (time range padded for clock skew). */
export function tracesUrl(run: Pick<RunRow, 'id' | 'startedAt' | 'createdAt' | 'finishedAt'>): string {
  const from = (run.startedAt ?? run.createdAt).getTime() - 60_000;
  const to = (run.finishedAt?.getTime() ?? Date.now()) + 5 * 60_000;
  return `/apm/traces?q=${encodeURIComponent(`trace_id:${traceIdPrefix(run.id)}*`)}&from=${from}&to=${to}`;
}

export function toRunDetail(run: RunRow, test: Pick<TestRow, 'name' | 'serviceId' | 'apmService' | 'baselineRunId'> | null): RunDetail {
  const config = normalizeConfig(run.config);
  const result = (run.result as RunResult) ?? null;
  return {
    ...toRunListItem(run),
    testName: test?.name ?? 'Deleted test',
    serviceId: test?.serviceId ?? null,
    apmService: test?.apmService ?? null,
    config,
    overrides: run.overrides ?? {},
    summary: (run.summary as RunSummary | null) ?? null,
    live: liveOf(run),
    error: run.error,
    plannedSec: testDuration(config.scenarios),
    traceIdPrefix: traceIdPrefix(run.id),
    tracesUrl: tracesUrl(run),
    breakpoint: (run.breakpoint as BreakingPoint | null) ?? null,
    logs: (run.logs ?? []) as RunDetail['logs'],
    isBaseline: test?.baselineRunId === run.id,
    ok: result === null ? null : result === 'passed',
  };
}
