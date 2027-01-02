// Telemetry monitor engine: evaluates metric, log, APM, error tracking and composite monitors
// through the read-only query seam, keeps per-group state (monitor_group_state), records every
// evaluation as a check result on the "query" location (engine/ingest.ts) and opens or resolves
// alerts, one per monitor (simple alert) or one per group (multi alert, error tracking).
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { coreOperation, currentLane, DbTiming, monitorReadTimeout, queryError, withDbLane, withDbTimeout, withDbTiming } from '../db/lanes';
import { validateConfig } from '../checks';
import { alerts, checkResults, monitorGroupState, monitors } from '../db/schema';
import { sha256 } from '../lib/crypto';
import { badRequest, errorMessage, HttpError } from '../lib/util';
import { formatDurationSeconds } from '../shared/metrics-query';
import {
  breaches,
  compositeTruth,
  compositeText,
  DETAIL_GROUPS,
  defaultTelemetryMessage,
  describeMonitorCondition,
  evaluateComposite,
  evaluatedQueries,
  evaluatesWholeWindow,
  formatMonitorValue,
  GROUP_STATUSES,
  isQueryMonitorType,
  isTelemetryMonitorType,
  monitorGroupBy,
  QUERY_LOCATION_ID,
  queryExploreLink,
  reducesQueriesFirst,
  renderMonitorMessage,
  tryParseComposite,
  validateCompositeConfig,
  type Comparator,
  type CompositeMonitorConfig,
  type Detection,
  type ErrorTrackingMonitorConfig,
  type EvaluatedGroup,
  type GroupStatus,
  type MonitorBand,
  type MonitorGroupRow,
  type MonitorPreview,
  type MonitorPreviewRequest,
  type QueryEvaluationDetails,
  type QueryMonitorConfig,
  type QueryMonitorType,
  type TelemetryMonitorType,
  type TemplateState,
} from '../shared/monitorquery';
import {
  ANOMALY_MIN_STEP_MS,
  anomalyBand,
  anomalyHistoryMs,
  buildEvaluationDetails,
  changeValue,
  coarseWindowWarning,
  evaluationWindow,
  fetchRangeFor,
  groupCounts,
  levelStatus,
  monitorLevel,
  monitorStep,
  NO_DATA_REASON,
  reduceWindow,
  rollingWindowPoints,
  sampleGroups,
  seriesStep,
  sortGroups,
  stepGroups,
  summarizeGroups,
  templateContext,
  templateState,
  toEvaluatedGroup,
  toMonitorBand,
  worstPerBucket,
  type BandPoint,
  type GroupSample,
  type GroupState,
  type StepConfig,
  type SummaryOptions,
} from '../shared/monitorquery-eval';
import { bucketSeconds, evaluateFormula, FormulaError, groupKey, groupLabel, parseFormula, reducePoints, type NamedQuery, type Point, type Reducer, type SeriesResult } from '../shared/query';
import type { MonitorStatus, Severity } from '../shared/types';
import { runTelemetryQuery } from '../telemetry/query';
import { unifiedErrorIssues } from '../telemetry/errors/monitor';
import { createAlert, resolveAlert, resolveAlertsByDedupKey, resolveMonitorAlerts, resolveMonitorGroupAlerts } from './alerts';
import type { Ctx } from './context';
import { downDependency, handleTransition, ingestEvaluation, queueMonitorNotification, type EvaluationOutcome, type IngestedEvaluation, type Monitor, type TransitionOptions, type Tx } from './ingest';
import { Semaphore } from './pool';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Rows per statement when writing group state. */
const CHUNK = 500;
/** Group keys longer than this are stored hashed (they are part of the table's primary key). */
const MAX_KEY_LENGTH = 1000;
const MAX_LABEL_LENGTH = 500;
const MAX_PREVIEW_SERIES = 50;
const MAX_PREVIEW_BANDS = 10;
const MAX_PREVIEW_RANGE_MS = 90 * 86_400_000;

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const finiteOrNull = (v: number | null | undefined): number | null => (finite(v) ? v : null);
const unique = (items: string[]): string[] => [...new Set(items.filter(Boolean))];
const toDate = (t: number | null): Date | null => (t === null ? null : new Date(t));
const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------- error issues (pluggable)

export interface ErrorIssue {
  id: string;
  title: string;
  service: string;
  env?: string | null;
  /** Epoch ms. */
  firstSeen: number;
  lastSeen: number;
  /** Occurrences in the queried [from, to). */
  count: number;
  regressedAt?: number | null;
  status: 'open' | 'resolved' | 'ignored';
}

export interface ErrorIssueQuery {
  /** Span search filter, e.g. "service:checkout env:prod". */
  query: string;
  from: number;
  to: number;
}

export type ErrorIssueProvider = (ctx: Ctx, q: ErrorIssueQuery) => Promise<{ issues: ErrorIssue[]; warnings: string[] }>;

let issueProvider: ErrorIssueProvider = unifiedErrorIssues;

/** Plugs in the source of error issues for error tracking monitors; null restores the default (the unified error inbox). */
export function setErrorIssueProvider(fn: ErrorIssueProvider | null): void {
  issueProvider = fn ?? unifiedErrorIssues;
}

async function fetchIssues(ctx: Ctx, q: ErrorIssueQuery): Promise<{ issues: ErrorIssue[]; warnings: string[] }> {
  const res = await issueProvider(ctx, q);
  return { issues: res.issues ?? [], warnings: res.warnings ?? [] };
}

// ---------------------------------------------------------------- running queries

interface FillPolicy {
  /** A count-like group that stops reporting counts as 0 (the no-data action is not alert/warn). */
  absenceIsZero: boolean;
  /** Known groups kept at 0 when they vanish: triggered ones (so they recover) and ones 0 would trigger. */
  known: Record<string, string>[];
  /** Finding nothing at all is the healthy answer, e.g. no FATAL lines on any host. */
  nothingIsOk: boolean;
}

const COUNT_AGGS = new Set(['count', 'cardinality']);

/** Log and span counts: a bucket without events is a zero, not missing data. */
const countLike = (q: NamedQuery) => q.source !== 'metrics' && (!q.measure || COUNT_AGGS.has(q.measure.agg));

function fillPolicy(c: QueryMonitorConfig, prev: GroupState[]): FillPolicy {
  const absenceIsZero = c.noData.action !== 'alert' && c.noData.action !== 'warn';
  const known: Record<string, string>[] = [];
  const t = c.thresholds;
  const zeroBreaches = breaches(0, t.critical, c.comparator) || (finite(t.warning) && breaches(0, t.warning, c.comparator));
  if (absenceIsZero) {
    const zeroTriggers = c.detection.mode === 'threshold' && c.aggregation !== 'count' && zeroBreaches;
    for (const g of prev) {
      if (g.key === '*') continue;
      const triggered = (g.status === 'alert' || g.status === 'warn') && g.reason !== NO_DATA_REASON;
      if (triggered || zeroTriggers) known.push(g.group);
    }
  }
  const nothingIsOk = absenceIsZero && c.detection.mode === 'threshold' && !zeroBreaches && !c.formula?.trim() && evaluatedQueries(c).every(countLike);
  return { absenceIsZero, known, nothingIsOk };
}

const tagShape = (g: Record<string, string>) => Object.keys(g).sort().join('\u0000');

/**
 * Zero-fills count-like log/span queries before the formula: empty buckets become 0, groups other
 * queries report (same tags) get a zero series so `errors / requests` is 0% rather than missing,
 * and (unless missing data should alert) an empty ungrouped count and known groups count as 0.
 */
function zeroFill(queries: NamedQuery[], results: Record<string, SeriesResult[]>, range: { from: number; to: number; step: number }, fill: FillPolicy): void {
  let grid: number[] | null = null;
  const zeros = (): Point[] => {
    if (!grid) {
      const times = new Set<number>();
      for (const list of Object.values(results)) for (const s of list) for (const [t] of s.points) times.add(t);
      const sorted = [...times].sort((a, b) => a - b);
      if (!sorted.length) for (let t = range.from; t < range.to; t += range.step) sorted.push(t);
      grid = sorted;
    }
    return grid.map((t): Point => [t, 0]);
  };
  for (const q of queries) {
    if (!countLike(q)) continue;
    const list = results[q.name] ?? (results[q.name] = []);
    for (const s of list) s.points = s.points.map(([t, v]): Point => [t, v ?? 0]);
    const keys = new Set(list.map((s) => groupKey(s.group)));
    const add = (group: Record<string, string>) => {
      const key = groupKey(group);
      if (keys.has(key)) return;
      keys.add(key);
      list.push({ group: { ...group }, label: groupLabel(group) || q.name, points: zeros() });
    };
    const by = (q.groupBy ?? []).map((k) => k.trim()).filter(Boolean);
    if (!by.length) {
      const othersHaveData = Object.entries(results).some(([name, l]) => name !== q.name && l.some((s) => s.points.some(([, v]) => v !== null)));
      if (!list.length && (fill.absenceIsZero || othersHaveData)) add({});
      continue;
    }
    const shape = list.length ? tagShape(list[0]!.group) : [...by].sort().join('\u0000');
    for (const [name, other] of Object.entries(results)) {
      if (name === q.name) continue;
      for (const s of other) if (tagShape(s.group) === shape) add(s.group);
    }
    if (fill.absenceIsZero) for (const g of fill.known) if (tagShape(g) === shape) add(g);
  }
}

interface QueryRun {
  /** Evaluated output: the formula's series, or the visible query's. */
  series: SeriesResult[];
  from: number;
  to: number;
  step: number;
  unit: string | null;
  warnings: string[];
}

/** Rewrites each query's points before the formula (see reducesQueriesFirst). */
type OperandTransform = (points: Point[], step: number) => Point[];

/**
 * Runs the evaluated queries over a range through the seam and applies the formula, after `operands`
 * when given. Query errors are 400s.
 */
async function runMonitorQueries(
  ctx: Ctx,
  c: QueryMonitorConfig,
  range: { from: number; to: number; step?: number; maxPoints?: number; whole?: boolean },
  fill: FillPolicy | null,
  operands?: OperandTransform,
): Promise<QueryRun> {
  const queries = evaluatedQueries(c);
  if (!queries.length) throw badRequest('The monitor has no query to evaluate');
  const runs = await Promise.all(
    queries.map(async (q) => {
      try {
        return await withDbLane(currentLane() === 'interactive' ? 'interactive' : 'background', true, () => runTelemetryQuery(ctx, q, { ...range, fresh: true }));
      } catch (err) {
        const mapped = queryError(err);
        if (mapped instanceof HttpError && mapped.statusCode < 500) throw badRequest(`Query ${q.name}: ${mapped.message}`);
        throw mapped;
      }
    }),
  );
  const first = runs[0]!;
  const warnings = unique(runs.flatMap((r) => r.warnings));
  const results: Record<string, SeriesResult[]> = {};
  queries.forEach((q, i) => {
    results[q.name] = runs[i]!.series.map((s) => ({ ...s, points: s.points.slice() }));
  });
  if (fill && !warnings.some((w) => /not available/i.test(w))) zeroFill(queries, results, first, fill);
  const formula = c.formula?.trim();
  if (!formula) {
    const series = results[queries[0]!.name] ?? [];
    return { series, from: first.from, to: first.to, step: first.step, unit: series.find((s) => s.unit)?.unit ?? null, warnings };
  }
  if (operands) queries.forEach((q, i) => (results[q.name] ?? []).forEach((s) => (s.points = operands(s.points, runs[i]!.step))));
  const seconds = operands ? () => c.window : bucketSeconds(first);
  try {
    return { series: evaluateFormula(parseFormula(formula), results, formula, seconds), from: first.from, to: first.to, step: first.step, unit: null, warnings };
  } catch (err) {
    if (err instanceof FormulaError) throw badRequest(`Formula: ${err.message}`);
    throw err;
  }
}

// ---------------------------------------------------------------- sampling (one evaluation's input)

interface CompositeState {
  expression: string;
  monitors: NonNullable<QueryEvaluationDetails['monitors']>;
  fired: boolean;
}

/** Everything one evaluation needs besides the previous group states. */
interface Sampled {
  type: TelemetryMonitorType;
  samples: GroupSample[];
  step: StepConfig;
  window: { from: number; to: number };
  warnings: string[];
  waitMs?: number;
  unit: string | null;
  /** One alert per group: multi alert query monitors and error tracking. */
  multi: boolean;
  groupBy: string[];
  notifyOnWarn: boolean;
  detection: Detection;
  /** Notification template; empty uses the type's default. */
  template: string;
  /** The alert condition in words. */
  condition: string;
  bands: Map<string, BandPoint[]>;
  /** No groups means OK rather than no data (error tracking once a provider is installed, counts of logs, spans and events). */
  emptyIsOk: boolean;
  composite?: CompositeState;
  issues?: Map<string, ErrorIssue>;
}

async function sampleQuery(ctx: Ctx, type: QueryMonitorType, c: QueryMonitorConfig, now: number, prev: GroupState[]): Promise<Sampled> {
  const w = evaluationWindow(c, now);
  const fill = fillPolicy(c, prev);
  // With reducesQueriesFirst, each query becomes its window value (one point at the window start) before the formula.
  const reduceOperand =
    (win: { from: number; to: number }, requireFullWindow: boolean): OperandTransform =>
    (points, step) => {
      const r = reduceWindow(points, win, step, c.aggregation, requireFullWindow);
      return r.hasData ? [[win.from, r.value]] : [];
    };
  const first = reducesQueriesFirst(c);
  const whole = evaluatesWholeWindow(c);
  const run = await runMonitorQueries(ctx, c, whole ? { from: w.from, to: w.to, whole } : fetchRangeFor(c, w), fill, first ? reduceOperand(w, c.requireFullWindow) : undefined);
  const warnings = [...run.warnings];
  let past: SeriesResult[] | undefined;
  if (c.detection.mode === 'change') {
    const shift = c.detection.compareToSeconds * SECOND;
    const pastWindow = { from: w.from - shift, to: w.to - shift };
    const pastRange = whole ? { ...pastWindow, whole } : { ...pastWindow, step: run.step, maxPoints: 300 };
    const p = await runMonitorQueries(ctx, c, pastRange, fill, first ? reduceOperand(pastWindow, false) : undefined);
    past = p.series;
    warnings.push(...p.warnings);
  }
  const groupBy = monitorGroupBy(c);
  const grouped = groupBy.length > 0;
  const { samples, bands } = sampleGroups(c, { series: run.series, step: run.step, past }, w, grouped);
  const coarse = whole ? null : coarseWindowWarning(c.window, run.step);
  if (coarse) warnings.push(coarse);
  return {
    type,
    samples,
    bands,
    step: { thresholds: c.thresholds, comparator: c.comparator, noData: c.noData, windowSeconds: c.window, grouped },
    window: { from: w.from, to: w.to },
    warnings: unique(warnings),
    unit: run.unit,
    multi: c.multiAlert && grouped,
    groupBy,
    notifyOnWarn: c.notifyOnWarn,
    detection: c.detection,
    template: c.message,
    condition: describeMonitorCondition(type, c) ?? '',
    emptyIsOk: grouped && fill.nothingIsOk && !warnings.some((w) => /not available/i.test(w)),
  };
}

async function sampleErrorTracking(ctx: Ctx, c: ErrorTrackingMonitorConfig, now: number, prev: GroupState[]): Promise<Sampled> {
  const from = now - c.window * SECOND;
  const res = await fetchIssues(ctx, { query: c.query.trim(), from, to: now });
  const known = new Set(prev.map((g) => g.key));
  const threshold = c.threshold ?? 1;
  const within = (t: number | null | undefined) => finite(t) && t >= from && t < now;
  const samples: GroupSample[] = [];
  const issues = new Map<string, ErrorIssue>();
  for (const issue of res.issues) {
    const key = `issue:${issue.id}`;
    if (issues.has(key)) continue;
    const match =
      issue.status === 'open' &&
      (c.trigger === 'new_issue' ? within(issue.firstSeen) : c.trigger === 'regression' ? within(issue.regressedAt) : finite(issue.count) && issue.count >= threshold);
    // Issues that no longer match stay while they are tracked, so their alerts resolve.
    if (!match && !known.has(key)) continue;
    issues.set(key, issue);
    const group: Record<string, string> = { issue: String(issue.id), service: issue.service || 'unknown' };
    if (issue.env) group.env = issue.env;
    samples.push({ key, group, label: issue.title || `Issue ${issue.id}`, value: finite(issue.count) ? issue.count : 0, hasData: true, status: match ? 'alert' : 'ok' });
  }
  return {
    type: 'error_tracking',
    samples,
    bands: new Map(),
    issues,
    step: { thresholds: { critical: threshold }, comparator: '>=', noData: { action: 'resolve', afterSeconds: 0 }, windowSeconds: c.window, grouped: true },
    window: { from, to: now },
    warnings: unique(res.warnings),
    unit: null,
    multi: true,
    groupBy: ['issue'],
    notifyOnWarn: false,
    detection: { mode: 'threshold' },
    template: c.message,
    condition: describeMonitorCondition('error_tracking', c) ?? '',
    emptyIsOk: true,
  };
}

async function sampleComposite(ctx: Ctx, c: CompositeMonitorConfig, now: number, intervalSeconds: number): Promise<Sampled> {
  const parsed = tryParseComposite(c.expression);
  if (!parsed.ok) throw badRequest(`Expression: ${parsed.error} (at position ${parsed.position})`);
  const ids = unique(c.monitors.map((r) => r.monitorId).filter((id) => UUID_RE.test(id)));
  const rows = ids.length ? await ctx.db.select({ id: monitors.id, name: monitors.name, status: monitors.status }).from(monitors).where(inArray(monitors.id, ids)) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const truth: Record<string, boolean> = {};
  const warnings: string[] = [];
  const subs = c.monitors.map((r) => {
    const row = byId.get(r.monitorId);
    if (!row) warnings.push(`Monitor ${r.ref} no longer exists and counts as not triggered`);
    const value = row ? compositeTruth(row.status, c.includeWarn) : false;
    truth[r.ref] = value;
    return { ref: r.ref, monitorId: r.monitorId, name: row?.name ?? 'Deleted monitor', status: row?.status ?? 'deleted', value };
  });
  const fired = evaluateComposite(parsed.node, truth);
  const expression = c.expression.trim();
  return {
    type: 'composite',
    samples: [{ key: '*', group: {}, label: '', value: fired ? 1 : 0, hasData: true, status: fired ? 'alert' : 'ok' }],
    bands: new Map(),
    step: { thresholds: { critical: 1 }, comparator: '>=', noData: { action: 'resolve', afterSeconds: 0 }, windowSeconds: intervalSeconds, grouped: false },
    window: { from: now - intervalSeconds * SECOND, to: now },
    warnings,
    unit: null,
    multi: false,
    groupBy: [],
    notifyOnWarn: false,
    detection: { mode: 'threshold' },
    template: c.message,
    condition: compositeText(expression, compositeNames(subs)),
    emptyIsOk: false,
    composite: { expression, monitors: subs, fired },
  };
}

/** Samples a validated telemetry monitor config at `now`. */
async function sampleTelemetry(ctx: Ctx, type: TelemetryMonitorType, config: unknown, now: number, prev: GroupState[], intervalSeconds: number): Promise<Sampled> {
  let s: Sampled;
  if (isQueryMonitorType(type)) s = await sampleQuery(ctx, type, config as QueryMonitorConfig, now, prev);
  else if (type === 'error_tracking') s = await sampleErrorTracking(ctx, config as ErrorTrackingMonitorConfig, now, prev);
  else s = await sampleComposite(ctx, config as CompositeMonitorConfig, now, intervalSeconds);
  for (const sample of s.samples) {
    if (sample.key.length > MAX_KEY_LENGTH) sample.key = `h:${sha256(sample.key)}`;
    if (sample.label.length > MAX_LABEL_LENGTH) sample.label = `${sample.label.slice(0, MAX_LABEL_LENGTH - 1)}…`;
  }
  return s;
}

// ---------------------------------------------------------------- level, summary and wording

function finalLevel(groups: GroupState[], s: Sampled): GroupStatus {
  const level = monitorLevel(groups);
  return level === 'no_data' && s.emptyIsOk ? 'ok' : level;
}

const summaryOptions = (s: Sampled): SummaryOptions => ({ comparator: s.step.comparator, thresholds: s.step.thresholds, detection: s.detection, unit: s.unit, groupBy: s.groupBy });

const fmtValue = (s: Sampled, v: number | null | undefined) => formatMonitorValue(v, s.detection, s.unit);

const compositeNames = (monitors: Array<{ ref: string; name: string }>) => (ref: string) => monitors.find((x) => x.ref === ref)?.name ?? ref;

/** The check result message: "2 of 12 hosts alerting; max 97.2% > 90%". */
function evaluationSummary(s: Sampled, groups: GroupState[]): string {
  if (s.composite) {
    if (s.composite.fired) return compositeText(s.composite.expression, compositeNames(s.composite.monitors));
    const subs = s.composite.monitors.map((x) => `${x.name}: ${x.status}`).join(', ');
    return `Not alerting${subs ? ` (${subs})` : ''}`;
  }
  if (s.type === 'error_tracking') {
    const alerting = sortGroups(groups.filter((g) => g.status === 'alert').map(toEvaluatedGroup), '>=');
    if (!alerting.length) return s.emptyIsOk ? (groups.length ? 'No issues alerting' : 'No matching issues') : (s.warnings[0] ?? 'No data');
    const top = alerting[0]!;
    const what = `"${top.label}" in ${top.group.service ?? 'unknown service'} (${top.value ?? 0} in ${formatDurationSeconds(s.step.windowSeconds)})`;
    return alerting.length === 1 ? what : `${alerting.length} issues alerting; ${what} and ${alerting.length - 1} more`;
  }
  if (!groups.length && s.emptyIsOk) return `No matching ${s.type === 'log' ? 'logs' : s.type === 'event' ? 'events' : 'spans'} (OK)`;
  return summarizeGroups(groups.map(toEvaluatedGroup), summaryOptions(s));
}

function evaluationDetails(s: Sampled, groups: GroupState[], level: GroupStatus, extraWarnings: string[] = []): QueryEvaluationDetails {
  const details = buildEvaluationDetails(groups, { ...summaryOptions(s), window: s.window, warnings: unique([...s.warnings, ...extraWarnings]), level });
  if (s.waitMs) details.waitMs = s.waitMs;
  if (s.composite) {
    details.expression = s.composite.expression;
    details.monitors = s.composite.monitors;
  }
  return details;
}

const isNoData = (g: GroupState) => g.value === null && (g.reason === NO_DATA_REASON || !g.reason);

/** "97.2% > 90%", "no data", or why there is no value. */
function conditionText(s: Sampled, g: GroupState, level: 'alert' | 'warn'): string {
  if (g.value === null) return isNoData(g) ? 'no data' : (g.reason ?? 'no value');
  const t = s.step.thresholds;
  const threshold = level === 'warn' && finite(t.warning) ? t.warning : t.critical;
  return `${fmtValue(s, g.value)} ${s.step.comparator} ${fmtValue(s, threshold)}`;
}

/** Alert summary: "High CPU: 97.2% > 90%", "High CPU on host:web-3: …", "Errors: "TypeError…" in checkout". */
function alertSummary(m: Monitor, s: Sampled, g: GroupState | undefined, level: 'alert' | 'warn'): string {
  if (s.composite) return `${m.name}: ${compositeText(s.composite.expression, compositeNames(s.composite.monitors))}`;
  if (!g) return `${m.name} is ${level === 'warn' ? 'warning' : 'alerting'}`;
  if (s.type === 'error_tracking') return `${m.name}: "${g.label}" in ${g.group.service ?? 'unknown service'}`;
  const label = g.key === '*' ? '' : g.label;
  const warn = level === 'warn' ? ' (warning)' : '';
  if (isNoData(g)) return `${m.name}: no data${label ? ` from ${label}` : ''}${warn}`;
  return s.multi && label ? `${m.name} on ${label}: ${conditionText(s, g, level)}${warn}` : `${m.name}: ${conditionText(s, g, level)}${label ? ` on ${label}` : ''}${warn}`;
}

const monitorUrl = (ctx: Ctx, id: string) => `${ctx.config.baseUrl}/monitors/${id}`;

function renderTemplate(ctx: Ctx, m: Monitor, s: Sampled, g: GroupState | undefined, state: TemplateState): string {
  const template = s.template.trim() || defaultTelemetryMessage(s.type, s.groupBy.length > 0);
  return renderMonitorMessage(
    template,
    templateContext({
      state,
      value: g?.value ?? null,
      thresholds: s.step.thresholds,
      comparator: s.step.comparator,
      detection: s.detection,
      unit: s.unit,
      monitorName: m.name,
      monitorUrl: monitorUrl(ctx, m.id),
      label: g?.label ?? '',
      group: g?.group ?? {},
      windowSeconds: s.step.windowSeconds,
      lastTriggeredAt: g && (g.status === 'alert' || g.status === 'warn') ? g.since : null,
    }),
  );
}

/** A relative link to the monitor's data (metrics, logs or traces explorer) for `range`. */
function exploreLinkFor(m: Pick<Monitor, 'type' | 'config'>, range: { from: number; to: number }, group?: Record<string, string>): string | null {
  const g = group && Object.keys(group).length ? group : undefined;
  if (isQueryMonitorType(m.type)) return queryExploreLink(m.type, m.config as unknown as QueryMonitorConfig, range, g);
  if (m.type === 'error_tracking') {
    const c = m.config as unknown as Partial<ErrorTrackingMonitorConfig>;
    const tag = (k: string, v: string) => `${k}:${/[\s"]/.test(v) ? JSON.stringify(v) : v}`;
    if (g?.issue) return `/errors/issues/${encodeURIComponent(g.issue)}`;
    const q = [String(c.query ?? '').trim(), g?.service ? tag('service', g.service) : '', g?.env ? tag('env', g.env) : ''].filter(Boolean).join(' ');
    return `/errors?${new URLSearchParams({ q, from: String(Math.round(range.from)), to: String(Math.round(range.to)) }).toString()}`;
  }
  return null;
}

/** Alert details: the rendered message, then the facts (value, threshold, group, window) and links. */
function alertDetails(ctx: Ctx, m: Monitor, s: Sampled, g: GroupState | undefined, now: number): { details: string; exploreUrl: string | null } {
  const text = renderTemplate(ctx, m, s, g, g ? templateState(g.status, g.reason) : 'alert');
  const lines: string[] = [];
  if (s.composite) {
    lines.push(`Expression: ${s.composite.expression}`);
    for (const x of s.composite.monitors) lines.push(`${x.ref}: ${x.name} is ${x.status}${x.value ? ' (triggered)' : ''}`);
  } else if (s.type === 'error_tracking' && g) {
    const issue = s.issues?.get(g.key);
    lines.push(`Issue: ${g.label}`, `Service: ${g.group.service ?? '-'}${g.group.env ? ` (env ${g.group.env})` : ''}`);
    lines.push(`Occurrences: ${g.value ?? 0} in the last ${formatDurationSeconds(s.step.windowSeconds)}`);
    if (issue && finite(issue.firstSeen)) lines.push(`First seen: ${new Date(issue.firstSeen).toISOString()}`);
  } else if (g) {
    const t = s.step.thresholds;
    lines.push(`Value: ${fmtValue(s, g.value)}${g.value === null && g.reason && !isNoData(g) ? ` (${g.reason})` : ''}`);
    lines.push(`Threshold: ${s.step.comparator} ${fmtValue(s, t.critical)}${finite(t.warning) ? ` (warning ${s.step.comparator} ${fmtValue(s, t.warning)})` : ''}`);
    if (g.key !== '*') lines.push(`Group: ${g.label}`);
    lines.push(`Window: last ${formatDurationSeconds(s.step.windowSeconds)}, to ${new Date(s.window.to).toISOString()}`);
  }
  if (s.condition) lines.push(`Condition: ${s.condition}`);
  const link = exploreLinkFor(m, { from: Math.min(s.window.from, now - HOUR), to: now }, g?.group);
  lines.push(`Monitor: ${monitorUrl(ctx, m.id)}`);
  if (link) lines.push(`Explore: ${ctx.config.baseUrl}${link}`);
  return { details: [text, '', ...lines].join('\n').trim(), exploreUrl: link ? `${ctx.config.baseUrl}${link}` : null };
}

/** Channel notification texts for monitor status changes. */
function transitionMessages(ctx: Ctx, m: Monitor, s: Sampled, groups: GroupState[], summary: string): TransitionOptions['messages'] {
  const sorted = sortGroups(groups, s.step.comparator);
  const counts = groupCounts(groups);
  const withSummary = (text: string, n: number) => (!text ? summary : n > 1 ? `${text}\n\n${summary}` : text);
  const alerting = sorted.find((g) => g.status === 'alert');
  const warning = sorted.find((g) => g.status === 'warn');
  const down = withSummary(renderTemplate(ctx, m, s, alerting, alerting ? templateState(alerting.status, alerting.reason) : 'alert'), counts.alert);
  return {
    down,
    reminder: down,
    degraded: withSummary(renderTemplate(ctx, m, s, warning, warning ? templateState(warning.status, warning.reason) : 'warning'), counts.warn),
    up: renderTemplate(ctx, m, s, sorted[0], 'recovery') || summary,
  };
}

// ---------------------------------------------------------------- group state persistence

type GroupRow = typeof monitorGroupState.$inferSelect;

const toGroupState = (r: GroupRow): GroupState => ({
  key: r.groupKey,
  group: r.group ?? {},
  label: r.label,
  status: (GROUP_STATUSES as readonly string[]).includes(r.status) ? (r.status as GroupStatus) : 'ok',
  reason: r.reason,
  value: r.value,
  since: r.since.getTime(),
  lastEvaluatedAt: r.lastEvaluatedAt?.getTime() ?? null,
  lastDataAt: r.lastDataAt?.getTime() ?? null,
  lastNotifiedAt: r.lastNotifiedAt?.getTime() ?? null,
});

async function loadGroups(ctx: Ctx, monitorId: string): Promise<GroupState[]> {
  const rows = await ctx.db.select().from(monitorGroupState).where(eq(monitorGroupState.monitorId, monitorId));
  return rows.map(toGroupState);
}

/** Writes an evaluation's group states (notification columns are left to the alerting step). */
async function saveGroups(tx: Tx, monitorId: string, groups: GroupState[], removed: GroupState[]): Promise<void> {
  for (const keys of chunks(removed.map((g) => g.key))) {
    await tx.delete(monitorGroupState).where(and(eq(monitorGroupState.monitorId, monitorId), inArray(monitorGroupState.groupKey, keys)));
  }
  const rows = groups.map((g) => ({
    monitorId,
    groupKey: g.key,
    group: g.group,
    label: g.label,
    status: g.status,
    reason: g.reason,
    value: finiteOrNull(g.value),
    since: new Date(g.since),
    lastEvaluatedAt: toDate(g.lastEvaluatedAt),
    lastDataAt: toDate(g.lastDataAt),
  }));
  for (const batch of chunks(rows)) {
    await tx
      .insert(monitorGroupState)
      .values(batch)
      .onConflictDoUpdate({
        target: [monitorGroupState.monitorId, monitorGroupState.groupKey],
        set: {
          group: sql.raw('excluded."group"'),
          label: sql.raw('excluded.label'),
          status: sql.raw('excluded.status'),
          reason: sql.raw('excluded.reason'),
          value: sql.raw('excluded.value'),
          since: sql.raw('excluded.since'),
          lastEvaluatedAt: sql.raw('excluded.last_evaluated_at'),
          lastDataAt: sql.raw('excluded.last_data_at'),
        },
      });
  }
}

/** Forgets a monitor's group states and resolves its per-group alerts (resume, changed queries). */
export async function resetMonitorGroups(ctx: Ctx, monitorId: string, reason: string): Promise<void> {
  await ctx.mutex.run(`qm:${monitorId}`, async () => {
    await ctx.db.delete(monitorGroupState).where(eq(monitorGroupState.monitorId, monitorId));
  });
  await resolveMonitorGroupAlerts(ctx, monitorId, reason);
}

// ---------------------------------------------------------------- evaluation

interface GroupNote {
  lastNotifiedAt: Date | null;
  notifiedLevel: string | null;
}

interface EvalOutcome extends EvaluationOutcome {
  groups: GroupState[];
  removed: GroupState[];
  /** Per-group alert bookkeeping as it was before this evaluation. */
  notes: Map<string, GroupNote>;
}

async function applyEvaluation(tx: Tx, monitorId: string, s: Sampled, now: number): Promise<EvalOutcome> {
  const rows = await tx.select().from(monitorGroupState).where(eq(monitorGroupState.monitorId, monitorId));
  const notes = new Map(rows.map((r) => [r.groupKey, { lastNotifiedAt: r.lastNotifiedAt, notifiedLevel: r.notifiedLevel }]));
  const result = stepGroups(s.step, rows.map(toGroupState), s.samples, now);
  await saveGroups(tx, monitorId, result.groups, result.removed);
  const level = finalLevel(result.groups, s);
  return {
    level,
    warning: result.groups.some((g) => g.status === 'warn'),
    message: evaluationSummary(s, result.groups),
    details: { query: evaluationDetails(s, result.groups, level, result.warnings) },
    groups: result.groups,
    removed: result.removed,
    notes,
  };
}

export interface TelemetryEvaluation {
  status: MonitorStatus;
  level: GroupStatus;
  message: string;
}

/** A failed evaluation (bad query, store error) is recorded with the groups' last states kept. */
async function recordFailure(ctx: Ctx, m: Monitor, prev: GroupState[], now: number, latencyMs: number, waitMs: number, err: unknown): Promise<TelemetryEvaluation | null> {
  const mapped = queryError(err);
  const msg = errorMessage(mapped);
  if (!(mapped instanceof HttpError)) ctx.log.warn(`evaluating "${m.name}" failed: ${msg}`);
  const level: GroupStatus = prev.length ? monitorLevel(prev) : m.status === 'up' ? 'ok' : 'no_data';
  const details = buildEvaluationDetails(prev, { warnings: [msg], level });
  if (waitMs) details.waitMs = waitMs;
  const res = await ingestEvaluation(ctx, {
    monitorId: m.id,
    at: new Date(now),
    latencyMs,
    step: async () => ({
      level,
      warning: prev.some((g) => g.status === 'warn'),
      message: `Evaluation failed: ${msg}`,
      details: { query: details },
    }),
  });
  if (res && await failureEpisode(ctx, m.id)) {
    const blocker = res.inMaintenance ? 'maintenance' : await downDependency(ctx, m);
    if (!blocker && m.serviceId) await createAlert(ctx, {
      serviceId: m.serviceId,
      monitorId: m.id,
      dedupKey: evaluationKey(m.id),
      summary: `${m.name}: evaluation failed three times`,
      details: `${res.message}\n\nMonitor: ${monitorUrl(ctx, m.id)}`,
      severity: m.severity as Severity,
      source: 'monitor',
      meta: { monitorType: m.type, runbookUrl: m.runbookUrl, evaluation: true },
    });
    if (!blocker) await queueMonitorNotification(ctx, m, 'down', res.message, new Date(now));
  }
  return res ? { status: res.status, level, message: res.message } : null;
}

const failedEvaluation = (message: string): boolean => message.startsWith('Evaluation failed:');
const evaluationKey = (id: string): string => `monitor:${id}:evaluation-failed`;

/** The latest result is already committed; only the third consecutive failure starts an episode. */
async function failureEpisode(ctx: Ctx, id: string): Promise<boolean> {
  const history = await ctx.db.select({ message: checkResults.message }).from(checkResults)
    .where(and(eq(checkResults.monitorId, id), eq(checkResults.locationId, QUERY_LOCATION_ID)))
    .orderBy(desc(checkResults.createdAt), desc(checkResults.id)).limit(4);
  return history.length >= 3 && history.slice(0, 3).every((r) => failedEvaluation(r.message)) && (!history[3] || !failedEvaluation(history[3].message));
}

async function recoveredEvaluation(ctx: Ctx, m: Monitor): Promise<void> {
  if (!m.autoResolve) return;
  const history = await ctx.db.select({ message: checkResults.message }).from(checkResults)
    .where(and(eq(checkResults.monitorId, m.id), eq(checkResults.locationId, QUERY_LOCATION_ID)))
    .orderBy(desc(checkResults.createdAt), desc(checkResults.id)).limit(4);
  if (!history.length || failedEvaluation(history[0]!.message) || history.slice(1).length < 3 || !history.slice(1).every((r) => failedEvaluation(r.message))) return;
  const resolved = await resolveAlertsByDedupKey(ctx, m.id, evaluationKey(m.id), 'monitor evaluation recovered');
  if (resolved || !m.serviceId) await queueMonitorNotification(ctx, m, 'up', 'Monitor evaluation recovered.');
}

/**
 * Evaluates one telemetry monitor at `now` (default: the current time), persists the result and
 * group states and handles alerts and notifications. Null when the monitor is missing or paused.
 */
export const evaluateTelemetryMonitor = coreOperation(async (ctx: Ctx, monitorId: string, opts: { now?: number } = {}): Promise<TelemetryEvaluation | null> => {
  return ctx.mutex.run(`qm:${monitorId}`, async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const [m] = await ctx.db.select().from(monitors).where(eq(monitors.id, monitorId));
      if (!m || !m.enabled || !isTelemetryMonitorType(m.type)) return null;
      const type = m.type;
      const now = opts.now ?? Date.now();
      const prev = await loadGroups(ctx, m.id);
      const timing = new DbTiming();
      let s: Sampled;
      try {
        const v = validateConfig(type, m.config);
        if (!v.ok) throw badRequest(`Invalid configuration: ${v.error}`);
        s = await withDbTiming(timing, () => withDbTimeout(monitorReadTimeout(), () =>
          withDbLane('background', true, () => sampleTelemetry(ctx, type, v.config, now, prev, m.intervalSeconds))));
      } catch (err) {
        const measured = timing.result();
        return recordFailure(ctx, m, prev, now, measured.queryMs, measured.waitMs, err);
      }
      const measured = timing.result();
      s.waitMs = measured.waitMs;
      let stale = false;
      const res = await ingestEvaluation<EvalOutcome>(ctx, {
        monitorId: m.id,
        at: new Date(now),
        latencyMs: measured.queryMs,
        step: async (locked, tx) => {
          // Edited while the queries ran: evaluate the new definition instead.
          if (locked.type !== m.type || JSON.stringify(locked.config) !== JSON.stringify(m.config)) {
            stale = true;
            return null;
          }
          return applyEvaluation(tx, m.id, s, now);
        },
      });
      if (stale) continue;
      if (!res) return null;
      try {
        await recoveredEvaluation(ctx, m);
        await reconcileAlerts(ctx, res, s, now);
      } catch (err) {
        ctx.log.error(`alerting for "${m.name}" failed: ${errorMessage(err)}`);
      }
      return { status: res.status, level: res.outcome.level, message: res.message };
    }
    return null;
  });
});

// ---------------------------------------------------------------- alerts

interface OpenAlert {
  id: number;
  dedupKey: string;
  meta: Record<string, unknown>;
}

async function openAlerts(ctx: Ctx, monitorId: string): Promise<OpenAlert[]> {
  return ctx.db
    .select({ id: alerts.id, dedupKey: alerts.dedupKey, meta: alerts.meta })
    .from(alerts)
    .where(and(eq(alerts.monitorId, monitorId), inArray(alerts.status, ['triggered', 'acknowledged'])));
}

const monitorKey = (monitorId: string) => `monitor:${monitorId}`;

/** Dedup key of a group's alert: `monitor:<id>:<groupKey>`, hashed when long. */
export function groupDedupKey(monitorId: string, key: string): string {
  const full = `monitor:${monitorId}:${key}`;
  return full.length <= 200 ? full : `monitor:${monitorId}:h:${sha256(key).slice(0, 32)}`;
}

const ownKey = (monitorId: string, dedupKey: string) => dedupKey === monitorKey(monitorId) || dedupKey.startsWith(`${monitorKey(monitorId)}:`);
const opsvorn = (via: string) => ({ via, name: 'Opsvorn' });

async function reconcileAlerts(ctx: Ctx, res: IngestedEvaluation<EvalOutcome>, s: Sampled, now: number): Promise<void> {
  const open = (await openAlerts(ctx, res.monitor.id)).filter((a) => ownKey(res.monitor.id, a.dedupKey));
  if (s.multi) await reconcileMulti(ctx, res, s, now, open);
  else await reconcileSimple(ctx, res, s, now, open);
}

/** One alert per monitor (dedup `monitor:<id>`), opened and resolved by the status transition. */
async function reconcileSimple(ctx: Ctx, res: IngestedEvaluation<EvalOutcome>, s: Sampled, now: number, open: OpenAlert[]): Promise<void> {
  const m = res.monitor;
  const { prevStatus: prev, status: next } = res;
  const own = open.filter((a) => a.dedupKey === monitorKey(m.id));
  const sorted = sortGroups(res.outcome.groups, s.step.comparator);
  const worst = sorted.find((g) => g.status === 'alert') ?? sorted[0];

  // Per-group alert bookkeeping only applies to multi alert mode.
  if ([...res.outcome.notes.values()].some((n) => n.notifiedLevel || n.lastNotifiedAt)) {
    await ctx.db.update(monitorGroupState).set({ lastNotifiedAt: null, notifiedLevel: null }).where(eq(monitorGroupState.monitorId, m.id));
  }
  // A warning alert gives way to the critical one (both use the monitor's dedup key).
  const warnAlerts = own.filter((a) => a.meta?.level === 'warn');
  if (next === 'down' && prev !== 'down' && warnAlerts.length && m.serviceId && !(await downDependency(ctx, m))) {
    for (const a of warnAlerts) await resolveAlert(ctx, a.id, opsvorn('escalated to alert'));
  }
  const content = alertDetails(ctx, m, s, worst, now);
  await handleTransition(ctx, m, prev, next, res.message, new Date(now), {
    alert: {
      summary: alertSummary(m, s, worst, 'alert'),
      details: content.details,
      meta: { level: 'alert', groupKey: worst?.key ?? '*', value: worst?.value ?? null, exploreUrl: content.exploreUrl },
    },
    messages: transitionMessages(ctx, m, s, res.outcome.groups, res.message),
  });

  if (s.notifyOnWarn && next === 'degraded' && prev !== 'degraded' && m.serviceId) {
    const stillOpen = (await openAlerts(ctx, m.id)).some((a) => a.dedupKey === monitorKey(m.id));
    if (!stillOpen && !(await downDependency(ctx, m))) {
      const warnGroup = sorted.find((g) => g.status === 'warn');
      const c = alertDetails(ctx, m, s, warnGroup, now);
      await createAlert(ctx, {
        serviceId: m.serviceId,
        monitorId: m.id,
        dedupKey: monitorKey(m.id),
        summary: alertSummary(m, s, warnGroup, 'warn'),
        details: c.details,
        severity: 'warning',
        source: 'monitor',
        meta: { monitorType: m.type, runbookUrl: m.runbookUrl, level: 'warn', groupKey: warnGroup?.key ?? '*', value: warnGroup?.value ?? null, exploreUrl: c.exploreUrl },
      });
    }
  }

  if (!m.autoResolve) return;
  if (next === 'pending' && (prev === 'down' || prev === 'degraded')) {
    // Every group stopped reporting and was dropped: nothing is left to alert on.
    if (own.length) await resolveMonitorAlerts(ctx, m.id, 'no data');
  } else if (next === 'up') {
    for (const a of warnAlerts) await resolveAlert(ctx, a.id, opsvorn('monitor recovery'));
  }
  // Group alerts left from multi alert mode.
  for (const a of open) if (a.dedupKey !== monitorKey(m.id) && a.dedupKey !== evaluationKey(m.id)) await resolveAlert(ctx, a.id, opsvorn('alerting mode changed'));
}

/**
 * One alert per group (dedup `monitor:<id>:<group>`): opened once per episode when the group alerts
 * (or warns, with notifyOnWarn) and the monitor status confirms it; resolved when the group
 * recovers (autoResolve) or is removed. Channel notifications stay per monitor.
 */
async function reconcileMulti(ctx: Ctx, res: IngestedEvaluation<EvalOutcome>, s: Sampled, now: number, open: OpenAlert[]): Promise<void> {
  const m = res.monitor;
  const at = new Date(now);
  await handleTransition(ctx, m, res.prevStatus, res.status, res.message, at, { alert: null, messages: transitionMessages(ctx, m, s, res.outcome.groups, res.message) });

  let blocked: boolean | undefined;
  const isBlocked = async () => {
    if (blocked === undefined) blocked = res.inMaintenance || !m.serviceId || (await downDependency(ctx, m)) !== null;
    return blocked;
  };
  const openByKey = new Map<string, OpenAlert[]>();
  for (const a of open) openByKey.set(a.dedupKey, [...(openByKey.get(a.dedupKey) ?? []), a]);
  const keep = new Set<string>();
  const existing = new Set<string>();
  const notes: { key: string; lastNotifiedAt: Date | null; notifiedLevel: string | null }[] = [];

  for (const g of res.outcome.groups) {
    const dedupKey = groupDedupKey(m.id, g.key);
    existing.add(dedupKey);
    const want = g.status === 'alert' ? 'alert' : g.status === 'warn' && s.notifyOnWarn ? 'warn' : null;
    const note = res.outcome.notes.get(g.key);
    if (!want) {
      if (!m.autoResolve) keep.add(dedupKey);
      if (note?.notifiedLevel || note?.lastNotifiedAt) notes.push({ key: g.key, lastNotifiedAt: null, notifiedLevel: null });
      continue;
    }
    keep.add(dedupKey);
    const confirmed = want === 'alert' ? res.status === 'down' : res.status === 'down' || res.status === 'degraded';
    const notified = note?.notifiedLevel ?? null;
    // Once per episode; an alert-level alert also covers the group's warnings.
    if (!confirmed || notified === 'alert' || notified === want) continue;
    if (await isBlocked()) continue;
    if (want === 'alert') for (const a of openByKey.get(dedupKey) ?? []) if (a.meta?.level === 'warn') await resolveAlert(ctx, a.id, opsvorn('escalated to alert'));
    const c = alertDetails(ctx, m, s, g, now);
    await createAlert(ctx, {
      serviceId: m.serviceId!,
      monitorId: m.id,
      dedupKey,
      summary: alertSummary(m, s, g, want),
      details: c.details,
      severity: want === 'alert' ? (m.severity as Severity) : 'warning',
      source: 'monitor',
      meta: { monitorType: m.type, runbookUrl: m.runbookUrl, level: want, groupKey: g.key, group: g.group, value: g.value, exploreUrl: c.exploreUrl },
    });
    notes.push({ key: g.key, lastNotifiedAt: at, notifiedLevel: want });
  }

  for (const a of open) {
    if (keep.has(a.dedupKey) || a.dedupKey === evaluationKey(m.id) || !m.autoResolve) continue;
    const via = existing.has(a.dedupKey) ? 'monitor recovery' : a.dedupKey === monitorKey(m.id) ? 'alerting mode changed' : 'group removed';
    await resolveAlert(ctx, a.id, opsvorn(via));
  }
  for (const n of notes) {
    await ctx.db
      .update(monitorGroupState)
      .set({ lastNotifiedAt: n.lastNotifiedAt, notifiedLevel: n.notifiedLevel })
      .where(and(eq(monitorGroupState.monitorId, m.id), eq(monitorGroupState.groupKey, n.key)));
  }
}

// ---------------------------------------------------------------- preview (editor + detail chart)

/** Evaluates a (possibly unsaved) monitor definition without persisting anything, plus chart data. */
export async function previewMonitor(ctx: Ctx, req: MonitorPreviewRequest, now = Date.now()): Promise<MonitorPreview> {
  const type = String(req.type ?? '');
  if (!isTelemetryMonitorType(type)) throw badRequest('Previews are available for metric, log, event, APM, error tracking and composite monitors');
  const v = validateConfig(type, req.config);
  if (!v.ok) throw badRequest(v.error);
  const selfId = typeof req.monitorId === 'string' && UUID_RE.test(req.monitorId) ? req.monitorId : null;
  if (type === 'composite') {
    const issues = validateCompositeConfig(v.config as unknown as CompositeMonitorConfig, selfId);
    if (issues.length) throw badRequest(issues.map((i) => i.message).join('; '));
  }
  const to = finite(req.to) ? Math.min(req.to, now) : now;
  const from = finite(req.from) ? req.from : to - HOUR;
  if (!(to > from)) throw badRequest('"to" must be after "from"');
  if (to - from > MAX_PREVIEW_RANGE_MS) throw badRequest('The preview range can be at most 90 days');

  // A range ending in the past is evaluated as of its end (without the monitor's current states).
  const at = to < now - MINUTE ? to : now;
  let prev: GroupState[] = [];
  let intervalSeconds = 60;
  if (selfId) {
    const [m] = await ctx.db.select({ type: monitors.type, intervalSeconds: monitors.intervalSeconds }).from(monitors).where(eq(monitors.id, selfId));
    if (m?.type === type) {
      intervalSeconds = m.intervalSeconds;
      if (at === now) prev = await loadGroups(ctx, selfId);
    }
  }
  const s = await sampleTelemetry(ctx, type, v.config, at, prev, intervalSeconds);
  const result = stepGroups(s.step, prev, s.samples, at);
  const level = finalLevel(result.groups, s);
  const evaluated = sortGroups(result.groups.map(toEvaluatedGroup), s.step.comparator);
  const preview: MonitorPreview = {
    series: [],
    evaluation: {
      at,
      window: s.window,
      status: levelStatus(level),
      level,
      groups: evaluated.slice(0, DETAIL_GROUPS),
      counts: groupCounts(evaluated),
      total: evaluated.length,
      message: evaluationSummary(s, result.groups),
    },
    thresholds: { ...s.step.thresholds, comparator: s.step.comparator },
    unit: s.unit,
    from,
    to,
    step: monitorStep(to - from, 300),
    warnings: unique([...s.warnings, ...result.warnings]),
    ...(s.composite ? { monitors: s.composite.monitors } : {}),
  };
  if (isQueryMonitorType(type)) await chartQuery(ctx, v.config as unknown as QueryMonitorConfig, s, evaluated, { from, to }, prev, preview);
  return preview;
}

/**
 * What evaluations over the range would have compared with the thresholds when the queries run over
 * whole windows: every point is a query of its own, so long windows get fewer of them.
 */
async function wholeWindowRun(ctx: Ctx, c: QueryMonitorConfig, range: { from: number; to: number }, fill: FillPolicy): Promise<QueryRun> {
  const windowMs = c.window * SECOND;
  const change = c.detection.mode === 'change' ? c.detection : null;
  const span = range.to - range.from;
  const step = monitorStep(span, Math.min(30, Math.max(6, Math.floor((6 * span) / windowMs))));
  const at = (end: number) => runMonitorQueries(ctx, c, { from: end - windowMs, to: end, whole: true }, fill);
  const valuesOf = (run: QueryRun) => new Map(run.series.map((s) => [groupKey(s.group), reducePoints(s.points, 'last')]));

  const times: number[] = [];
  for (let t = Math.floor(range.from / step) * step; t < range.to; t += step) times.push(t);
  const groups = new Map<string, SeriesResult>();
  const values: Array<Map<string, number | null>> = [];
  const warnings: string[] = [];
  let unit: string | null = null;
  for (let i = 0; i < times.length; i += 4) {
    const windows = await Promise.all(
      times.slice(i, i + 4).map(async (t) => {
        const end = Math.min(t + step, range.to);
        return { run: await at(end), past: change ? await at(end - change.compareToSeconds * SECOND) : null };
      }),
    );
    for (const { run, past } of windows) {
      for (const s of run.series) if (!groups.has(groupKey(s.group))) groups.set(groupKey(s.group), { group: s.group, label: s.label, points: [], ...(s.unit ? { unit: s.unit } : {}) });
      const now = valuesOf(run);
      const before = past && valuesOf(past);
      values.push(before ? new Map([...now].map(([key, v]) => [key, changeValue(v, before.get(key) ?? null, change!.changeType).value])) : now);
      warnings.push(...run.warnings, ...(past?.warnings ?? []));
      unit ??= run.unit;
    }
  }
  const series = [...groups].map(([key, s]) => ({ ...s, points: times.map((t, i): Point => [t, values[i]!.get(key) ?? null]) }));
  return { series, from: times[0] ?? range.from, to: range.to, step, unit, warnings: unique(warnings) };
}

/** Chart series over the preview range: raw output, % change, or raw plus anomaly band / forecast line. */
async function chartQuery(
  ctx: Ctx,
  c: QueryMonitorConfig,
  s: Sampled,
  evaluated: EvaluatedGroup[],
  range: { from: number; to: number },
  prev: GroupState[],
  out: MonitorPreview,
): Promise<void> {
  const d = c.detection;
  const fill = fillPolicy(c, prev);
  const rank = new Map(evaluated.map((g, i) => [g.key, i]));
  const worstFirst = (list: SeriesResult[]) => [...list].sort((a, b) => (rank.get(groupKey(a.group)) ?? Infinity) - (rank.get(groupKey(b.group)) ?? Infinity));
  const bands: MonitorBand[] = [];
  let run: QueryRun;
  let series: SeriesResult[];
  const warnings: string[] = [];

  if (d.mode === 'anomaly') {
    // History at the chart's resolution where it fits in 1500 buckets, coarser (like the evaluation) otherwise.
    const visibleStep = Math.max(monitorStep(range.to - range.from, 300), ANOMALY_MIN_STEP_MS);
    const history = anomalyHistoryMs(d, visibleStep);
    const step = Math.max(visibleStep, monitorStep(range.to - range.from + history, 1500));
    run = await runMonitorQueries(ctx, c, { from: range.from - history, to: range.to, step, maxPoints: 1500 }, fill);
    const visibleFrom = Math.floor(range.from / run.step) * run.step;
    const ordered = worstFirst(run.series);
    for (const sr of ordered.slice(0, MAX_PREVIEW_BANDS)) {
      const times = sr.points.filter(([t]) => t >= visibleFrom).map(([t]) => t);
      const band = anomalyBand(sr.points, d, seriesStep(sr.points, run.step), times).filter((b): b is BandPoint => b !== null);
      if (band.length) bands.push(toMonitorBand('anomaly', sr.group, groupLabel(sr.group), band));
    }
    series = ordered.map((sr) => ({ ...sr, points: sr.points.filter(([t]) => t >= visibleFrom) }));
    run = { ...run, from: visibleFrom };
  } else if (evaluatesWholeWindow(c)) {
    run = await wholeWindowRun(ctx, c, range, fill);
    series = worstFirst(run.series);
  } else if (d.mode === 'threshold' || d.mode === 'change') {
    // What each evaluation would have compared with the thresholds: the window ending at every bucket,
    // at the evaluation's own bucket size where the range allows, the worst of each chart bucket shown.
    const windowMs = c.window * SECOND;
    const display = monitorStep(range.to - range.from, 300);
    const evalStep = evaluationWindow(c, range.to).step;
    const step = Math.max(evalStep, monitorStep(range.to - range.from + windowMs, 1400));
    const from = Math.floor(range.from / step) * step;
    // With reducesQueriesFirst the queries are rolled before the formula, so its output is already the window value.
    const first = reducesQueriesFirst(c);
    const reducer = c.aggregation as Reducer;
    const rollQueries =
      (shift: number): OperandTransform =>
      (points, step) =>
        rollingWindowPoints(points, { from: from - shift, to: range.to - shift }, step, windowMs, reducer, evalStep);
    run = await runMonitorQueries(ctx, c, { from: from - windowMs, to: range.to, step, maxPoints: 1500 }, fill, first ? rollQueries(0) : undefined);
    const roll = (points: Point[], shift = 0) =>
      first ? points : rollingWindowPoints(points, { from: from - shift, to: range.to - shift }, run.step, windowMs, reducer, evalStep);
    const change = d.mode === 'change' ? d : null;
    let past: Map<string, Map<number, number | null>> | null = null;
    if (change) {
      const shift = change.compareToSeconds * SECOND;
      const p = await runMonitorQueries(
        ctx,
        c,
        { from: from - windowMs - shift, to: range.to - shift, step: run.step, maxPoints: 1500 },
        fill,
        first ? rollQueries(shift) : undefined,
      );
      warnings.push(...p.warnings);
      past = new Map(p.series.map((sr) => [groupKey(sr.group), new Map(roll(sr.points, shift).map(([t, v]) => [Math.round((t + shift) / run.step), v]))]));
    }
    series = worstFirst(run.series).map((sr, i) => {
      if (i >= MAX_PREVIEW_SERIES) return sr;
      const points = roll(sr.points);
      if (!change) return { ...sr, points: worstPerBucket(points, display, c.comparator) };
      const p = past?.get(groupKey(sr.group));
      const changes = points.map(([t, v]): Point => [t, p ? changeValue(v, p.get(Math.round(t / run.step)) ?? null, change.changeType).value : null]);
      return { group: sr.group, label: sr.label, points: worstPerBucket(changes, display, c.comparator), ...(change.changeType === 'absolute' && sr.unit ? { unit: sr.unit } : {}) };
    });
    run = { ...run, from, step: Math.max(display, run.step) };
  } else {
    run = await runMonitorQueries(ctx, c, { from: range.from, to: range.to, step: monitorStep(range.to - range.from, 300), maxPoints: 300 }, fill);
    series = worstFirst(run.series);
    if (d.mode === 'forecast') {
      for (const sr of series.slice(0, MAX_PREVIEW_BANDS)) {
        const band = s.bands.get(groupKey(sr.group));
        if (band?.length) bands.push(toMonitorBand('forecast', sr.group, groupLabel(sr.group), band));
      }
    }
  }
  if (series.length > MAX_PREVIEW_SERIES) {
    warnings.push(`Showing the ${MAX_PREVIEW_SERIES} worst of ${series.length} series`);
    series = series.slice(0, MAX_PREVIEW_SERIES);
  }
  out.series = series;
  if (bands.length) out.band = bands;
  out.from = run.from;
  out.to = run.to;
  out.step = run.step;
  out.unit = d.mode === 'change' && d.changeType === 'percent' ? null : (run.unit ?? out.unit ?? null);
  out.warnings = unique([...out.warnings, ...run.warnings, ...warnings]);
}

// ---------------------------------------------------------------- group listing

/** Current group states of a telemetry monitor, worst first, with their alert and an explore link. */
export async function listMonitorGroups(ctx: Ctx, m: Monitor, now = Date.now()): Promise<MonitorGroupRow[]> {
  if (!isTelemetryMonitorType(m.type)) return [];
  const states = await loadGroups(ctx, m.id);
  if (!states.length) return [];
  const open = (await openAlerts(ctx, m.id)).filter((a) => ownKey(m.id, a.dedupKey));
  const byKey = new Map(open.map((a) => [a.dedupKey, a.id]));
  const own = byKey.get(monitorKey(m.id)) ?? null;
  const cfg = m.config as Record<string, unknown>;
  const query = isQueryMonitorType(m.type);
  const comparator: Comparator = query ? ((cfg.comparator as Comparator | undefined) ?? '>') : '>=';
  const multi = m.type === 'error_tracking' || (query && cfg.multiAlert === true);
  const windowSeconds = finite(cfg.window) ? cfg.window : m.intervalSeconds;
  const range = { from: now - Math.max(HOUR, 2 * windowSeconds * SECOND), to: now };
  return sortGroups(states, comparator).map((g) => ({
    ...toEvaluatedGroup(g),
    since: new Date(g.since).toISOString(),
    lastEvaluatedAt: iso(g.lastEvaluatedAt),
    lastDataAt: iso(g.lastDataAt),
    alertId: multi ? (byKey.get(groupDedupKey(m.id, g.key)) ?? null) : g.status === 'alert' || g.status === 'warn' ? own : null,
    exploreUrl: exploreLinkFor(m, range, g.group),
  }));
}

// ---------------------------------------------------------------- runner

const COMPOSITE_TRIGGER_WINDOW_MS = 60_000;
const COMPOSITE_TRIGGERS_PER_WINDOW = 10;

/**
 * Runs telemetry monitor evaluations with bounded concurrency (one at a time per monitor) and
 * re-evaluates composites right after a monitor they reference changes status (leader only).
 */
export class QueryMonitorRunner {
  private pool: Semaphore;
  private inflight = new Set<string>();
  private again = new Set<string>();
  private tasks = new Set<Promise<void>>();
  private triggers = new Map<string, number[]>();
  private stopped = false;
  private unsubscribe: () => void;

  constructor(private ctx: Ctx) {
    this.pool = new Semaphore(Math.max(1, Math.min(ctx.config.maxConcurrentChecks, 20)));
    this.unsubscribe = ctx.bus.subscribe((e) => {
      if (e.type !== 'monitor' || this.stopped || !ctx.isLeader()) return;
      this.onStatusChange(e.monitorId).catch((err) => ctx.log.warn(`composite trigger failed: ${errorMessage(err)}`));
    });
  }

  get stats(): { running: number; waiting: number } {
    return { running: this.pool.running, waiting: this.pool.waiting };
  }

  active(id: string): boolean { return this.inflight.has(id); }

  /**
   * Starts an evaluation in the background. While the monitor is being evaluated, `rerun` queues
   * one more evaluation afterwards (Run now, composite triggers); otherwise the request is dropped.
   */
  run(m: Pick<Monitor, 'id' | 'name'>, rerun = false): boolean {
    if (this.stopped) return false;
    if (this.inflight.has(m.id)) {
      if (rerun) this.again.add(m.id);
      return rerun;
    }
    this.inflight.add(m.id);
    const task: Promise<void> = this.pool
      .run(async () => {
        do {
          this.again.delete(m.id);
          if (this.stopped) return;
          await evaluateTelemetryMonitor(this.ctx, m.id);
        } while (this.again.has(m.id) && !this.stopped);
      })
      .catch((err) => this.ctx.log.error(`monitor "${m.name}" evaluation failed: ${errorMessage(err)}`))
      .finally(() => {
        this.inflight.delete(m.id);
        this.again.delete(m.id);
        this.tasks.delete(task);
      });
    this.tasks.add(task);
    return true;
  }

  private async onStatusChange(monitorId: string): Promise<void> {
    const ref = JSON.stringify([{ monitorId }]);
    const composites = await this.ctx.db
      .select({ id: monitors.id, name: monitors.name })
      .from(monitors)
      .where(and(eq(monitors.type, 'composite'), eq(monitors.enabled, true), sql`${monitors.config}->'monitors' @> ${ref}::jsonb`));
    const now = Date.now();
    for (const c of composites) {
      if (c.id === monitorId || this.stopped) continue;
      const recent = (this.triggers.get(c.id) ?? []).filter((t) => now - t < COMPOSITE_TRIGGER_WINDOW_MS);
      if (recent.length >= COMPOSITE_TRIGGERS_PER_WINDOW) {
        this.triggers.set(c.id, recent);
        continue;
      }
      recent.push(now);
      this.triggers.set(c.id, recent);
      this.run(c, true);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe();
    await Promise.allSettled([...this.tasks]);
  }
}
