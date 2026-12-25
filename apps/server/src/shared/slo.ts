// SLO definitions shared by the server (src/slo, api/slos.ts) and the web app (pages/slos).
// Pure types and helpers only: no Node or database imports.
import type { IncidentSeverity } from './incidents';
import type { Measure } from './query';

// ---------------------------------------------------------------- SLIs

/**
 * monitor: good checks / all checks of some monitors (the original SLO type);
 * monitor_slice: good minutes / all minutes, a minute being bad when the monitors were down;
 * ratio: good events / valid events from two count queries;
 * time_slice: good slices / all slices, a slice being good when a query meets a condition.
 */
export const SLI_TYPES = ['monitor', 'monitor_slice', 'ratio', 'time_slice'] as const;
export type SliType = (typeof SLI_TYPES)[number];

export const SLI_TYPE_META: Record<SliType, { label: string; description: string; unit: string }> = {
  monitor: { label: 'Monitor checks', description: 'Share of successful checks of one or more monitors.', unit: 'checks' },
  monitor_slice: { label: 'Monitor uptime (time slices)', description: 'Share of minutes in which the monitors were up.', unit: 'minutes' },
  ratio: { label: 'Request ratio', description: 'Good events divided by valid events, from metrics, traces, logs or RUM.', unit: 'events' },
  time_slice: { label: 'Time slices', description: 'Share of 1- or 5-minute slices in which a query met a condition (p95 < 300 ms).', unit: 'slices' },
};

export const SLI_SOURCES = ['metrics', 'spans', 'logs', 'rum'] as const;
export type SliSource = (typeof SLI_SOURCES)[number];

export const SLI_SOURCE_LABEL: Record<SliSource, string> = { metrics: 'Metrics', spans: 'APM traces', logs: 'Logs', rum: 'RUM page views' };

/** A query counting events (ratio SLIs) or measuring a value (time-slice SLIs). */
export interface SliQuery {
  source: SliSource;
  /** metrics: a metric expression ("sum:http.requests{service:checkout}.as_count()"); spans, logs, rum: a search. */
  query: string;
  /** spans: only service entry spans (one per request). */
  entryOnly?: boolean;
  /** time-slice SLIs on spans, logs or rum: what to compute per slice (p95 of @duration…). */
  measure?: Measure;
}

export interface RatioSli {
  /** good: `numerator` counts good events; bad: it counts bad events (good = valid − bad). */
  mode: 'good' | 'bad';
  numerator: SliQuery;
  /** All valid events. */
  total: SliQuery;
}

export const SLICE_OPS = ['<', '<=', '>', '>='] as const;
export type SliceOp = (typeof SLICE_OPS)[number];

export interface TimeSliceSli {
  query: SliQuery;
  op: SliceOp;
  threshold: number;
  sliceMinutes: 1 | 5;
  /** A slice without data counts as good, bad, or is left out. */
  noData: 'good' | 'bad' | 'skip';
}

export interface MonitorSliceSli {
  sliceMinutes: 1 | 5;
  /** any: a slice is bad when any monitor was down in it; all: only when every monitor was down. */
  mode: 'any' | 'all';
}

/** The `sli` column: the block matching the SLO's sliType is used. */
export interface SliSpec {
  ratio?: RatioSli;
  timeSlice?: TimeSliceSli;
  monitorSlice?: MonitorSliceSli;
}

/** Group-by keys of monitor SLIs (other SLIs group by query tags or attributes). */
export const MONITOR_GROUP_KEYS = ['monitor', 'location'] as const;

/** RUM fields usable in SLI searches and group-bys (page views). */
export const RUM_SLI_FIELDS = ['service', 'app', 'env', 'version', 'route', 'path', 'host', 'country', 'device', 'browser', 'os', 'kind'] as const;
export const RUM_SLI_MEASURES = ['@lcp', '@fcp', '@inp', '@ttfb', '@cls', '@loading_time', '@duration'] as const;

// ---------------------------------------------------------------- windows

export const WINDOW_TYPES = ['rolling', 'calendar'] as const;
export type WindowType = (typeof WINDOW_TYPES)[number];
export const CALENDAR_UNITS = ['week', 'month', 'quarter'] as const;
export type CalendarUnit = (typeof CALENDAR_UNITS)[number];
export const ROLLING_PRESETS = [7, 28, 30, 90] as const;

export interface WindowLike {
  windowType: string;
  windowDays: number;
  calendarUnit: string | null;
  timezone: string;
}

export function windowLabel(w: WindowLike): string {
  if (w.windowType === 'calendar') {
    const unit = (CALENDAR_UNITS as readonly string[]).includes(w.calendarUnit ?? '') ? w.calendarUnit : 'month';
    return `Calendar ${unit}${w.timezone && w.timezone !== 'UTC' ? ` (${w.timezone})` : ''}`;
  }
  return `${w.windowDays} day${w.windowDays === 1 ? '' : 's'}`;
}

export function windowShortLabel(w: WindowLike): string {
  if (w.windowType === 'calendar') return w.calendarUnit === 'week' ? 'This week' : w.calendarUnit === 'quarter' ? 'This quarter' : 'This month';
  return `${w.windowDays}d`;
}

// ---------------------------------------------------------------- alert policies

export const POLICY_ACTIONS = ['page', 'ticket', 'notify'] as const;
export type PolicyAction = (typeof POLICY_ACTIONS)[number];

export interface SloAlertPolicy {
  /** Stable key: alerts dedup on `slo:<sloId>:<id>`. */
  id: string;
  name: string;
  /** burn: both windows burn at least `burnRate`x; budget: remaining budget under `budgetBelow`. */
  kind: 'burn' | 'budget';
  longWindowMinutes?: number;
  shortWindowMinutes?: number;
  burnRate?: number;
  /** Fraction of the budget (0.25 = 25 % left). */
  budgetBelow?: number;
  /** Burn policies: once firing, stay firing until the short window burns slower than this (default: burnRate). */
  recoverBelow?: number;
  /** page: high-urgency alert on the SLO's service; ticket: low-urgency (warning) alert; notify: channels only. */
  action: PolicyAction;
  channelIds?: string[];
  /** Grouped SLOs: evaluate every group separately (one alert per group). */
  perGroup?: boolean;
  enabled: boolean;
}

/** Multi-window, multi-burn-rate defaults from the Google SRE workbook (for a 30-day budget). */
export function defaultAlertPolicies(): SloAlertPolicy[] {
  return [
    { id: 'fast-burn', name: 'Fast burn: 2% of budget in 1 hour', kind: 'burn', longWindowMinutes: 60, shortWindowMinutes: 5, burnRate: 14.4, action: 'page', enabled: true },
    { id: 'medium-burn', name: 'Medium burn: 5% of budget in 6 hours', kind: 'burn', longWindowMinutes: 360, shortWindowMinutes: 30, burnRate: 6, action: 'page', enabled: true },
    { id: 'slow-burn', name: 'Slow burn: 10% of budget in 1 day', kind: 'burn', longWindowMinutes: 1440, shortWindowMinutes: 120, burnRate: 3, action: 'ticket', enabled: true },
    { id: 'steady-burn', name: 'Steady burn: 10% of budget in 3 days', kind: 'burn', longWindowMinutes: 4320, shortWindowMinutes: 360, burnRate: 1, action: 'ticket', enabled: true },
    { id: 'budget-low', name: 'Less than 25% of the budget left', kind: 'budget', budgetBelow: 0.25, action: 'notify', enabled: false },
  ];
}

/** What a pre-v2 SLO with `burnAlert` paged on: 14.4x over both 1 hour and 5 minutes, resolved once the last 5 minutes burn under 1x. */
export const LEGACY_BURN_POLICY: SloAlertPolicy = {
  id: 'legacy',
  name: 'Fast burn (1 hour and 5 minutes)',
  kind: 'burn',
  longWindowMinutes: 60,
  shortWindowMinutes: 5,
  burnRate: 14.4,
  recoverBelow: 1,
  action: 'page',
  enabled: true,
};

/** Policies an SLO runs: its own, or the legacy fast-burn page when it only has `burnAlert`. */
export function effectivePolicies(slo: { alertPolicies: SloAlertPolicy[] | null | undefined; burnAlert: boolean }): SloAlertPolicy[] {
  const own = slo.alertPolicies ?? [];
  if (own.length) return own;
  return slo.burnAlert ? [LEGACY_BURN_POLICY] : [];
}

export type PolicyVerdict = 'fire' | 'ok' | 'unknown';

/**
 * Multi-window AND: a burn policy fires only while BOTH windows burn at least the factor, and
 * recovers as soon as either drops below it (or, with `recoverBelow`, once the short window burns
 * slower than that or has no data, like pre-v2 SLOs). A window without data otherwise keeps the
 * current state.
 */
export function judgePolicy(
  policy: SloAlertPolicy,
  burn: (minutes: number) => number | null,
  budgetRemaining: number | null,
  firing = false,
): PolicyVerdict {
  if (policy.kind === 'budget') {
    if (budgetRemaining === null || policy.budgetBelow === undefined) return 'unknown';
    return budgetRemaining < policy.budgetBelow ? 'fire' : 'ok';
  }
  const factor = policy.burnRate ?? 1;
  const long = burn(policy.longWindowMinutes ?? 60);
  const short = burn(policy.shortWindowMinutes ?? 5);
  if (firing && policy.recoverBelow !== undefined) return (short ?? 0) < policy.recoverBelow ? 'ok' : 'fire';
  if (long === null || short === null) return 'unknown';
  return long >= factor && short >= factor ? 'fire' : 'ok';
}

/** Every burn window (in minutes) an SLO needs: the standard ones plus its policies' windows. */
export function burnWindowMinutes(policies: SloAlertPolicy[]): number[] {
  const set = new Set(Object.values(BURN_WINDOWS));
  for (const p of policies) {
    if (p.kind !== 'burn') continue;
    if (p.longWindowMinutes) set.add(p.longWindowMinutes);
    if (p.shortWindowMinutes) set.add(p.shortWindowMinutes);
  }
  return [...set].sort((a, b) => a - b);
}

// ---------------------------------------------------------------- error-budget policies

export interface SloBudgetPolicy {
  id: string;
  name: string;
  /** at_risk: remaining budget under `threshold`; exhausted: none left. */
  when: 'at_risk' | 'exhausted';
  threshold?: number;
  notifyChannelIds?: string[];
  declareIncident?: boolean;
  incidentSeverity?: IncidentSeverity;
  /** Freeze releases of the SLO's service while the policy is active. */
  freeze?: boolean;
  /** POSTed a JSON payload when the policy triggers and when it clears. */
  webhookUrl?: string;
  enabled: boolean;
}

export function budgetPolicyActive(p: SloBudgetPolicy, budgetRemaining: number | null): boolean | null {
  if (budgetRemaining === null) return null;
  return p.when === 'exhausted' ? budgetRemaining <= 0 : budgetRemaining < (p.threshold ?? 0.25);
}

export function describeBudgetPolicy(p: SloBudgetPolicy): string {
  const when = p.when === 'exhausted' ? 'When the budget is exhausted' : `When less than ${pct(p.threshold ?? 0.25)} of the budget is left`;
  const actions = [
    p.freeze ? 'freeze releases' : '',
    p.declareIncident ? `declare a ${p.incidentSeverity ?? 'SEV-3'} incident` : '',
    p.notifyChannelIds?.length ? `notify ${p.notifyChannelIds.length} channel${p.notifyChannelIds.length === 1 ? '' : 's'}` : '',
    p.webhookUrl ? 'call a webhook' : '',
  ].filter(Boolean);
  return `${when}: ${actions.length ? actions.join(', ') : 'record an event'}`;
}

// ---------------------------------------------------------------- status

export const BURN_WINDOWS: Record<string, number> = { '5m': 5, '30m': 30, '1h': 60, '2h': 120, '6h': 360, '1d': 1440, '3d': 4320 };

export type SloState = 'ok' | 'warning' | 'breached' | 'no_data';

export const SLO_STATE_LABEL: Record<SloState, string> = { ok: 'OK', warning: 'Warning', breached: 'Breached', no_data: 'No data' };

/** Fraction of events (or time) allowed to be bad: 0.001 for a 99.9 % target. */
export function allowedErrorRate(target: number): number {
  return Math.max(1e-6, (100 - target) / 100);
}

export function stateOf(sli: number | null, target: number, warningTarget: number | null | undefined, budgetRemaining: number | null): SloState {
  if (sli === null) return 'no_data';
  if (sli < target || (budgetRemaining !== null && budgetRemaining <= 0)) return 'breached';
  if (warningTarget !== null && warningTarget !== undefined && sli < warningTarget) return 'warning';
  return 'ok';
}

/** Short window label: 5 → "5m", 60 → "1h", 1440 → "1d". */
export function minutesLabel(min: number): string {
  if (min % 1440 === 0) return `${min / 1440}d`;
  if (min % 60 === 0) return `${min / 60}h`;
  return `${min}m`;
}

export function pct(fraction: number, digits = 0): string {
  return `${(fraction * 100).toFixed(digits)}%`;
}

/** The error budget left: "62%", or "Used up" once nothing remains (how far below zero is noise). */
export function budgetLeft(remaining: number | null | undefined, digits = 0): string {
  if (remaining === null || remaining === undefined) return '—';
  return remaining <= 0 ? 'Used up' : pct(remaining, digits);
}

/** The same inside a sentence: "62% of the error budget left" or "error budget used up". */
export function budgetPhrase(remaining: number, digits = 0): string {
  return remaining <= 0 ? 'error budget used up' : `${pct(remaining, digits)} of the error budget left`;
}

export function formatSli(sli: number | null | undefined, digits = 3): string {
  if (sli === null || sli === undefined) return '—';
  return `${sli.toFixed(digits)}%`;
}

export interface SloGroupStatus {
  /** Group key ("service:checkout", "monitor:<id>,location:eu"). */
  grp: string;
  label: string;
  sli: number | null;
  good: number;
  total: number;
  budgetRemaining: number | null;
  burn: Record<string, number | null>;
  state: SloState;
}

/** SLO status as the API returns it: the pre-v2 fields, plus optional v2 ones. */
export interface SloStatusInfo {
  /** Percent (99.95), null without data. */
  sli: number | null;
  good: number;
  total: number;
  /** Fraction of the error budget left in the window (negative when overspent). */
  budgetRemaining: number | null;
  burnRate1h: number | null;
  burnRate5m: number | null;
  burnRate6h: number | null;
  state?: SloState;
  /** Burn rate per window ("5m", "1h", "3d"…). */
  burn?: Record<string, number | null>;
  windowLabel?: string;
  windowFrom?: number;
  windowTo?: number;
  computedAt?: number | null;
  groups?: SloGroupStatus[];
  /** When the budget runs out at the burn rate of the last day (null when it is not burning). */
  exhaustionAt?: number | null;
  error?: string | null;
  warnings?: string[];
  /** History is still being backfilled. */
  backfilling?: boolean;
  /** Time-slice SLIs: slice length (the budget counts every slice of the window). */
  sliceMinutes?: number | null;
  /** Corrected (excluded) minutes in the window. */
  correctedMinutes?: number;
  /** Error budget in SLI units (checks, events, slices): allowed in the window and spent so far. */
  budgetUnits?: { allowed: number; spent: number } | null;
}

// ---------------------------------------------------------------- reports

export interface SloReportScope {
  serviceId?: string | null;
  team?: string | null;
  tags?: string[];
  sloIds?: string[];
}

export interface SloReportRow {
  sloId: string;
  name: string;
  service: string | null;
  team: string | null;
  target: number;
  sli: number | null;
  met: boolean | null;
  good: number;
  total: number;
  /** Share of the period's error budget spent (1 = all of it). */
  budgetConsumed: number | null;
  worstDays: { day: string; sli: number }[];
  incidents: { id: string; ref: string; title: string; severity: string; createdAt: number }[];
  alerts: number;
}

export interface SloReportData {
  period: { from: number; to: number; label: string };
  slos: SloReportRow[];
  summary: { slos: number; met: number; missed: number; noData: number };
}

// ---------------------------------------------------------------- API shapes

export interface SloCorrection {
  id: string;
  sloId: string;
  description: string;
  category: string;
  kind: 'once' | 'recurring' | 'maintenance';
  startsAt: string | null;
  endsAt: string | null;
  cron: string | null;
  durationMinutes: number | null;
  timezone: string;
  maintenanceWindowId: string | null;
  createdAt: string;
}

export const CORRECTION_CATEGORIES = ['scheduled_maintenance', 'outside_business_hours', 'deployment', 'other'] as const;

export const SLO_EVENT_KINDS = ['state', 'policy_fired', 'policy_resolved', 'budget_policy', 'correction', 'freeze', 'definition'] as const;
export type SloEventKind = (typeof SLO_EVENT_KINDS)[number];

export interface SloEvent {
  id: number;
  sloId: string;
  ts: number;
  kind: SloEventKind;
  message: string;
  meta: Record<string, unknown>;
}

export interface SloFreeze {
  id: string;
  sloId: string | null;
  sloName: string | null;
  serviceId: string | null;
  services: string[];
  reason: string;
  source: 'policy' | 'manual';
  policyId: string | null;
  startedAt: string;
  endsAt: string | null;
  endedAt: string | null;
  endedBy: string | null;
}

export interface SloFreezeState {
  service: string;
  frozen: boolean;
  freezes: SloFreeze[];
}
