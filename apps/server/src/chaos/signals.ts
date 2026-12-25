// Signals a run watches: steady-state checks (guardrails) evaluated against Opsvorn's own monitors,
// SLOs and telemetry queries, and expected detections ("did the monitor fire and page?").
import { and, asc, eq, gte, inArray, isNotNull, ne } from 'drizzle-orm';
import { alerts, incidents, monitorEvents, monitors, notifications, services, slos } from '../db/schema';
import type { Ctx } from '../engine/context';
import { computeSlo } from '../engine/slo';
import { errorMessage } from '../lib/util';
import type { ChaosCheck, ChaosDefinition, ChaosDetection, CheckState, DetectionResult } from '../shared/chaos';
import { SEVERITY_META, type IncidentSeverity } from '../shared/incidents';
import { reduceSeries } from '../shared/query';
import { runTelemetryQuery } from '../telemetry/query';

/** Source of alerts created by fire drills; they never count as detections. */
export const DRILL_SOURCE = 'chaos-drill';

export interface CheckReading {
  ok: boolean | null;
  value: number | null;
  unit?: string;
  message: string;
}

export interface CheckNames {
  monitors: Map<string, string>;
  slos: Map<string, string>;
  services: Map<string, string>;
}

/** Names of the monitors, SLOs and services a definition refers to, for labels. */
export async function loadCheckNames(ctx: Ctx, def: Pick<ChaosDefinition, 'checks' | 'detections'>): Promise<CheckNames> {
  const monitorIds = [
    ...new Set([...def.checks.flatMap((c) => (c.kind === 'monitor' ? [c.monitorId] : [])), ...def.detections.flatMap((d) => (d.kind === 'monitor' ? [d.monitorId] : []))]),
  ];
  const sloIds = [...new Set(def.checks.flatMap((c) => (c.kind === 'slo' ? [c.sloId] : [])))];
  const serviceIds = [...new Set(def.detections.flatMap((d) => (d.kind === 'service_alert' ? [d.serviceId] : [])))];
  const [m, s, v] = await Promise.all([
    monitorIds.length ? ctx.db.select({ id: monitors.id, name: monitors.name }).from(monitors).where(inArray(monitors.id, monitorIds)) : [],
    sloIds.length ? ctx.db.select({ id: slos.id, name: slos.name }).from(slos).where(inArray(slos.id, sloIds)) : [],
    serviceIds.length ? ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, serviceIds)) : [],
  ]);
  return {
    monitors: new Map(m.map((r) => [r.id, r.name])),
    slos: new Map(s.map((r) => [r.id, r.name])),
    services: new Map(v.map((r) => [r.id, r.name])),
  };
}

export function checkLabel(check: ChaosCheck, names: CheckNames): string {
  if (check.kind === 'monitor') return `Monitor "${names.monitors.get(check.monitorId) ?? check.monitorId}" stays up`;
  if (check.kind === 'slo') return `SLO "${names.slos.get(check.sloId) ?? check.sloId}" burns below ${check.maxBurnRate}× (${check.window ?? '5m'})`;
  return `${check.name} stays ${check.op} ${check.threshold}`;
}

export function detectionLabel(det: ChaosDetection, names: CheckNames): string {
  const within = det.withinSec >= 120 ? `${Math.round(det.withinSec / 60)} min` : `${det.withinSec} s`;
  if (det.kind === 'monitor') return `Monitor "${names.monitors.get(det.monitorId) ?? det.monitorId}" fires within ${within}`;
  return `An alert opens on "${names.services.get(det.serviceId) ?? det.serviceId}" within ${within}`;
}

const STATUS_VALUE: Record<string, number> = { up: 1, degraded: 0.5, down: 0 };

/** Reads one check now. ok=null means "no opinion" (paused monitor, no data with noData=ok…). */
export async function readCheck(ctx: Ctx, check: ChaosCheck, now = Date.now()): Promise<CheckReading> {
  try {
    if (check.kind === 'monitor') {
      const [m] = await ctx.db.select({ status: monitors.status, enabled: monitors.enabled, name: monitors.name }).from(monitors).where(eq(monitors.id, check.monitorId));
      if (!m) return { ok: false, value: null, message: 'The monitor no longer exists' };
      if (!m.enabled || m.status === 'paused') return { ok: null, value: null, message: 'The monitor is paused' };
      if (m.status === 'maintenance') return { ok: null, value: null, message: 'The monitor is in maintenance' };
      if (m.status === 'pending') return { ok: null, value: null, message: 'The monitor has no result yet' };
      const bad = m.status === 'down' || (m.status === 'degraded' && Boolean(check.failOnDegraded));
      return { ok: !bad, value: STATUS_VALUE[m.status] ?? null, message: `The monitor is ${m.status}` };
    }
    if (check.kind === 'slo') {
      const [slo] = await ctx.db.select().from(slos).where(eq(slos.id, check.sloId));
      if (!slo) return { ok: false, value: null, message: 'The SLO no longer exists' };
      const status = await computeSlo(ctx.db, slo, new Date(now));
      const rate = check.window === '1h' ? status.burnRate1h : status.burnRate5m;
      if (rate === null) return { ok: null, value: null, unit: '×', message: 'No checks in the burn-rate window yet' };
      const value = Math.round(rate * 100) / 100;
      return { ok: rate <= check.maxBurnRate, value, unit: '×', message: `Burning the error budget at ${value}× (limit ${check.maxBurnRate}×)` };
    }
    const res = await runTelemetryQuery(ctx, { source: check.query.source, query: check.query.query, measure: check.query.measure }, { from: now - check.windowSec * 1000, to: now, maxPoints: 120 });
    const values = res.series.map((s) => reduceSeries(s, check.reducer)).filter((v): v is number => v !== null && Number.isFinite(v));
    const unit = res.series.find((s) => s.unit)?.unit;
    if (!values.length) {
      const fail = check.noData === 'fail';
      return { ok: fail ? false : null, value: null, unit, message: fail ? 'No data (treated as failing)' : 'No data' };
    }
    // The worst series decides: highest for "stay below", lowest for "stay above".
    const value = check.op === 'below' ? Math.max(...values) : Math.min(...values);
    const ok = check.op === 'below' ? value < check.threshold : value > check.threshold;
    const shown = Math.round(value * 1000) / 1000;
    return { ok, value: shown, unit, message: `${check.reducer === 'overall' ? '' : `${check.reducer} `}${shown}${unit ? ` ${unit}` : ''} (must stay ${check.op} ${check.threshold})` };
  } catch (err) {
    return { ok: null, value: null, message: `Could not evaluate: ${errorMessage(err)}` };
  }
}

/** Folds a reading into the check's state; returns true when the check has now breached (failAfter consecutive failures). */
export function applyReading(state: CheckState, check: ChaosCheck, reading: CheckReading, at: Date): boolean {
  state.ok = reading.ok;
  state.value = reading.value;
  state.unit = reading.unit;
  state.message = reading.message;
  state.evaluatedAt = at.toISOString();
  state.failures = reading.ok === false ? state.failures + 1 : 0;
  return reading.ok === false && state.failures >= (check.failAfter ?? 1);
}

/** Incidents declared at or after `since` that are at least as severe as `threshold`. */
export async function severeIncidents(ctx: Ctx, since: Date, threshold: 'SEV-1' | 'SEV-2' | 'SEV-3') {
  const rank = SEVERITY_META[threshold].rank;
  const severities = (Object.keys(SEVERITY_META) as IncidentSeverity[]).filter((s) => SEVERITY_META[s].rank <= rank);
  return ctx.db
    .select({ id: incidents.id, number: incidents.number, title: incidents.title, severity: incidents.severity, createdAt: incidents.createdAt })
    .from(incidents)
    .where(and(gte(incidents.createdAt, since), inArray(incidents.severity, severities), ne(incidents.state, 'resolved')))
    .orderBy(asc(incidents.createdAt))
    .limit(5);
}

export function newDetection(det: ChaosDetection, names: CheckNames): DetectionResult {
  return {
    detectionId: det.id,
    kind: det.kind,
    label: detectionLabel(det, names),
    withinSec: det.withinSec,
    requirePage: Boolean(det.requirePage),
    status: 'pending',
    detectedAt: null,
    ttdSec: null,
    alertId: null,
    pagedAt: null,
    ttpSec: null,
    ackedAt: null,
  };
}

const secondsBetween = (from: Date, to: Date) => Math.max(0, Math.round((to.getTime() - from.getTime()) / 100) / 10);

/**
 * Updates a detection result from the database. Detections are measured from the first injected fault.
 * `final` turns detections that never happened into "missed" even if their window hasn't elapsed.
 */
export async function refreshDetection(ctx: Ctx, det: ChaosDetection, result: DetectionResult, faultStart: Date, now: Date, final: boolean): Promise<DetectionResult> {
  let detectedAt: Date | null = null;
  let alert: { id: number; createdAt: Date; acknowledgedAt: Date | null } | null = null;
  const alertCols = { id: alerts.id, createdAt: alerts.createdAt, acknowledgedAt: alerts.acknowledgedAt };
  if (det.kind === 'monitor') {
    const [ev] = await ctx.db
      .select({ createdAt: monitorEvents.createdAt })
      .from(monitorEvents)
      .where(and(eq(monitorEvents.monitorId, det.monitorId), eq(monitorEvents.toStatus, 'down'), gte(monitorEvents.createdAt, faultStart)))
      .orderBy(asc(monitorEvents.createdAt))
      .limit(1);
    [alert = null] = await ctx.db
      .select(alertCols)
      .from(alerts)
      .where(and(eq(alerts.monitorId, det.monitorId), gte(alerts.createdAt, faultStart), ne(alerts.source, DRILL_SOURCE)))
      .orderBy(asc(alerts.createdAt))
      .limit(1);
    detectedAt = ev?.createdAt ?? alert?.createdAt ?? null;
  } else {
    [alert = null] = await ctx.db
      .select(alertCols)
      .from(alerts)
      .where(and(eq(alerts.serviceId, det.serviceId), gte(alerts.createdAt, faultStart), ne(alerts.source, DRILL_SOURCE)))
      .orderBy(asc(alerts.createdAt))
      .limit(1);
    detectedAt = alert?.createdAt ?? null;
  }
  const out: DetectionResult = { ...result };
  if (detectedAt) {
    out.detectedAt = detectedAt.toISOString();
    out.ttdSec = secondsBetween(faultStart, detectedAt);
    out.status = out.ttdSec <= det.withinSec ? 'fired' : 'late';
  } else {
    const elapsed = (now.getTime() - faultStart.getTime()) / 1000;
    out.status = final || elapsed > det.withinSec ? 'missed' : 'pending';
  }
  if (alert) {
    out.alertId = alert.id;
    out.ackedAt = alert.acknowledgedAt?.toISOString() ?? null;
    const [page] = await ctx.db
      .select({ sentAt: notifications.sentAt })
      .from(notifications)
      .where(and(eq(notifications.alertId, alert.id), eq(notifications.status, 'sent'), isNotNull(notifications.userId), isNotNull(notifications.sentAt)))
      .orderBy(asc(notifications.sentAt))
      .limit(1);
    if (page?.sentAt) {
      out.pagedAt = page.sentAt.toISOString();
      out.ttpSec = secondsBetween(faultStart, page.sentAt);
    }
  }
  return out;
}

/** A detection is still worth waiting for while it's pending, or fired but its page hasn't gone out yet. */
export function detectionOpen(result: DetectionResult): boolean {
  return result.status === 'pending' || (result.requirePage && result.status !== 'missed' && !result.pagedAt);
}
