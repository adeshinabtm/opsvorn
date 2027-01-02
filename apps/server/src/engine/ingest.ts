import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { coreOperation, withDbLane } from '../db/lanes';
import type { RunOutcome } from '../checks';
import { imageExt } from '../checks/mobile/screen';
import { channels, checkResults, locations, monitorDailyStats, monitorEvents, monitorLocationState, monitors, notifications } from '../db/schema';
import { errorMessage } from '../lib/util';
import { monitorTarget } from '../notify/build';
import { isTelemetryMonitorType, QUERY_LOCATION_ID, TELEMETRY_MONITOR_TYPES, type GroupStatus } from '../shared/monitorquery';
import type { CheckDetails, MonitorStatus, ResultStatus, Severity } from '../shared/types';
import { recordSyntheticTrace } from '../telemetry/traces/synthetic';
import { createAlert, resolveMonitorAlerts } from './alerts';
import type { Ctx } from './context';
import { applyResult, evaluateMonitor, type LocationState } from './evaluator';

export type Monitor = typeof monitors.$inferSelect;
export type { Tx };
type LocationRow = typeof monitorLocationState.$inferSelect;

export interface IngestInput {
  monitorId: string;
  locationId: string;
  outcome: RunOutcome;
  at?: Date;
  /** True when this result is an actual heartbeat ping (updates lastHeartbeatAt). */
  heartbeat?: boolean;
}

export function monitorLocations(m: Pick<Monitor, 'type' | 'locations'>, localId: string): string[] {
  if (m.type === 'heartbeat') return ['push'];
  if (isTelemetryMonitorType(m.type)) return [QUERY_LOCATION_ID];
  return m.locations.length ? m.locations : [localId];
}

const toState = (r: LocationRow): LocationState => ({
  locationId: r.locationId,
  status: r.status as LocationState['status'],
  consecutiveFailures: r.consecutiveFailures,
  consecutiveSuccesses: r.consecutiveSuccesses,
  lastResultAt: r.lastResultAt,
  lastLatencyMs: r.lastLatencyMs,
  lastMessage: r.lastMessage,
});

type Tx = Parameters<Parameters<Ctx['db']['transaction']>[0]>[0];

interface CheckRow {
  monitorId: string;
  locationId: string;
  status: ResultStatus;
  latencyMs: number;
  message: string;
  details: CheckDetails | null;
  artifact?: string | null;
  traceId?: string | null;
  at: Date;
}

/** Inserts a check result and adds it to the monitor's daily stats. */
async function recordCheck(tx: Tx, r: CheckRow): Promise<void> {
  const isUp = r.status === 'up' ? 1 : 0;
  await tx.insert(checkResults).values({
    monitorId: r.monitorId,
    locationId: r.locationId,
    status: r.status,
    latencyMs: r.latencyMs,
    message: r.message.slice(0, 1000),
    details: r.details,
    artifact: r.artifact ?? null,
    traceId: r.traceId ?? null,
    createdAt: r.at,
  });
  await tx
    .insert(monitorDailyStats)
    .values({ monitorId: r.monitorId, day: r.at.toISOString().slice(0, 10), total: 1, up: isUp, down: 1 - isUp, latencySum: r.latencyMs, latencyMax: r.latencyMs })
    .onConflictDoUpdate({
      target: [monitorDailyStats.monitorId, monitorDailyStats.day],
      set: {
        total: sql`${monitorDailyStats.total} + 1`,
        up: sql`${monitorDailyStats.up} + ${isUp}`,
        down: sql`${monitorDailyStats.down} + ${1 - isUp}`,
        latencySum: sql`${monitorDailyStats.latencySum} + ${r.latencyMs}`,
        latencyMax: sql`greatest(${monitorDailyStats.latencyMax}, ${r.latencyMs})`,
      },
    });
}

/** Applies a result to the location's consecutive-result state; returns it with the other locations' states. */
async function updateLocation(
  tx: Tx,
  m: Monitor,
  locationId: string,
  result: { status: ResultStatus; latencyMs: number; message: string; at: Date },
): Promise<{ next: LocationState; others: LocationState[] }> {
  const rows = await tx.select().from(monitorLocationState).where(eq(monitorLocationState.monitorId, m.id));
  const prevRow = rows.find((r) => r.locationId === locationId);
  const next = applyResult(prevRow ? toState(prevRow) : undefined, locationId, result, m);
  const stateValues = {
    status: next.status,
    consecutiveFailures: next.consecutiveFailures,
    consecutiveSuccesses: next.consecutiveSuccesses,
    lastResultAt: next.lastResultAt,
    lastLatencyMs: next.lastLatencyMs,
    lastMessage: next.lastMessage?.slice(0, 1000) ?? null,
  };
  await tx
    .insert(monitorLocationState)
    .values({ monitorId: m.id, locationId, ...stateValues })
    .onConflictDoUpdate({ target: [monitorLocationState.monitorId, monitorLocationState.locationId], set: stateValues });
  return { next, others: rows.filter((r) => r.locationId !== locationId).map(toState) };
}

/** Writes the monitor's new status (and a status event when it changed). */
async function saveStatus(tx: Tx, m: Monitor, status: MonitorStatus, message: string, at: Date, patch: Partial<Monitor>): Promise<boolean> {
  const prevStatus = m.status as MonitorStatus;
  const changed = status !== prevStatus;
  const full: Partial<Monitor> = { status, lastCheckAt: at, lastMessage: message, updatedAt: new Date(), ...patch };
  if (changed) full.statusChangedAt = at;
  await tx.update(monitors).set(full).where(eq(monitors.id, m.id));
  if (changed) await tx.insert(monitorEvents).values({ monitorId: m.id, fromStatus: prevStatus, toStatus: status, message, createdAt: at });
  return changed;
}

interface Ingested {
  monitor: Monitor;
  prevStatus: MonitorStatus;
  status: MonitorStatus;
  message: string;
  changed: boolean;
}

function announce(ctx: Ctx, res: Ingested, result: { locationId: string; status: ResultStatus; latencyMs: number; at: Date }): void {
  const type = res.monitor.type;
  ctx.metrics.checks.set(type, (ctx.metrics.checks.get(type) ?? 0) + 1);
  ctx.bus.emit({ type: 'result', monitorId: res.monitor.id, locationId: result.locationId, status: result.status, latencyMs: result.latencyMs, at: result.at.toISOString() });
  if (res.changed) {
    ctx.bus.emit({ type: 'monitor', monitorId: res.monitor.id, status: res.status, previous: res.prevStatus, message: res.message, at: result.at.toISOString() });
  }
}

/**
 * Records one probe result and re-evaluates the monitor. Monitor-level state changes (alerts, channel
 * notifications) happen after the transaction commits.
 */
export const ingestResult = coreOperation(async (ctx: Ctx, input: IngestInput): Promise<void> => {
  const { monitorId, locationId, outcome } = input;
  const at = input.at ?? new Date();
  let artifact = outcome.artifact ?? null;
  if (outcome.artifactBase64) {
    artifact = await ctx.artifacts.save(outcome.artifactBase64, imageExt(outcome.artifactBase64)).catch((err) => {
      ctx.log.warn(`failed to store screenshot: ${errorMessage(err)}`);
      return null;
    });
  }
  const inMaintenance = await ctx.maintenance.isUnderMaintenance(monitorId);
  const latency = Math.max(0, Math.round(outcome.latencyMs || 0));

  const res = await ctx.mutex.run(`monitor:${monitorId}`, () =>
    ctx.db.transaction(async (tx): Promise<Ingested | null> => {
      const [m] = await tx.select().from(monitors).where(eq(monitors.id, monitorId)).for('update');
      if (!m || !m.enabled) return null;
      await recordCheck(tx, {
        monitorId,
        locationId,
        status: outcome.status,
        latencyMs: latency,
        message: outcome.message ?? '',
        details: outcome.details ?? null,
        artifact,
        traceId: outcome.traceId ?? null,
        at,
      });

      const { next, others } = await updateLocation(tx, m, locationId, { status: outcome.status, latencyMs: latency, message: outcome.message, at });
      const ev = evaluateMonitor(
        [...others, next],
        {
          locations: monitorLocations(m, ctx.config.locationId),
          minFailingLocations: m.minFailingLocations,
          degradedThresholdMs: m.degradedThresholdMs,
          intervalSeconds: m.intervalSeconds,
        },
        at,
      );
      const prevStatus = m.status as MonitorStatus;
      let status: MonitorStatus = inMaintenance ? 'maintenance' : ev.status;
      if (status === 'pending' && !['pending', 'paused', 'maintenance'].includes(prevStatus)) status = prevStatus;
      const message = (ev.status === 'pending' ? outcome.message : ev.message).slice(0, 1000);

      const patch: Partial<Monitor> = { lastLatencyMs: latency };
      if (input.heartbeat) patch.lastHeartbeatAt = at;
      if (outcome.status === 'down' && next.status !== 'down' && m.retryIntervalSeconds && m.type !== 'heartbeat') {
        const retryAt = new Date(at.getTime() + m.retryIntervalSeconds * 1000);
        if (!m.nextRunAt || retryAt < m.nextRunAt) patch.nextRunAt = retryAt;
      }
      const changed = await saveStatus(tx, m, status, message, at, patch);
      return { monitor: m, prevStatus, status, message, changed };
    }),
  );
  if (!res) return;
  void recordSyntheticTrace(ctx, res.monitor, locationId, outcome).catch(() => undefined);

  announce(ctx, res, { locationId, status: outcome.status, latencyMs: latency, at });
  await handleTransition(ctx, res.monitor, res.prevStatus, res.status, res.message, at).catch((err) =>
    ctx.log.error(`transition handling for ${res.monitor.name} failed: ${errorMessage(err)}`),
  );
});

const HEALTHY: MonitorStatus[] = ['up', 'degraded'];

/**
 * A monitor that no location reports on any more (its runner was stopped) is not known to be up, so it goes back to
 * pending. A confirmed outage stays down: nothing says it has ended. `runningSince` is when this process began
 * scheduling checks: silence before that says nothing about the locations.
 */
export async function expireSilentMonitors(ctx: Ctx, runningSince: Date, at = new Date()): Promise<number> {
  const lastResult = sql`(select max(${monitorLocationState.lastResultAt}) from ${monitorLocationState} where ${monitorLocationState.monitorId} = ${monitors.id})`;
  const silent = await ctx.db
    .select({ id: monitors.id })
    .from(monitors)
    .where(
      and(
        eq(monitors.enabled, true),
        inArray(monitors.status, HEALTHY),
        notInArray(monitors.type, ['heartbeat', ...TELEMETRY_MONITOR_TYPES]),
        sql`greatest(${lastResult}, ${runningSince.toISOString()}::timestamptz) < ${at.toISOString()}::timestamptz - greatest(${monitors.intervalSeconds} * 3, ${monitors.intervalSeconds} + 120) * interval '1 second'`,
      ),
    )
    .limit(500);
  if (!silent.length) return 0;
  const names = new Map((await ctx.db.select({ id: locations.id, name: locations.name }).from(locations)).map((l) => [l.id, l.name]));
  let expired = 0;
  for (const { id } of silent) {
    const res = await ctx.mutex.run(`monitor:${id}`, () =>
      ctx.db.transaction(async (tx) => {
        const [m] = await tx.select().from(monitors).where(eq(monitors.id, id)).for('update');
        if (!m?.enabled || !HEALTHY.includes(m.status as MonitorStatus)) return null;
        const states = (await tx.select().from(monitorLocationState).where(eq(monitorLocationState.monitorId, id))).map(toState);
        const wanted = monitorLocations(m, ctx.config.locationId);
        if (evaluateMonitor(states, { ...m, locations: wanted }, at).active) return null;
        const remote = wanted.filter((l) => l !== ctx.config.locationId).length;
        const message = `No recent results from ${wanted.map((l) => names.get(l) ?? l).join(', ')}.${
          remote ? ` Check that ${remote === 1 ? 'its runner is' : 'the runners are'} still running.` : ''
        }`;
        await saveStatus(tx, m, 'pending', message, at, { lastCheckAt: m.lastCheckAt });
        return { previous: m.status as MonitorStatus, message };
      }),
    );
    if (!res) continue;
    expired++;
    ctx.bus.emit({ type: 'monitor', monitorId: id, status: 'pending', previous: res.previous, message: res.message, at: at.toISOString() });
  }
  return expired;
}

/** What one telemetry monitor evaluation produced (see engine/querymonitor.ts). */
export interface EvaluationOutcome {
  /** Worst group state: alert makes the result "down" (debounced by the failure threshold). */
  level: GroupStatus;
  /** Whether a warn-level group exists (keeps the monitor degraded while an alert is unconfirmed). */
  warning: boolean;
  message: string;
  details: CheckDetails;
}

export interface EvaluationInput<T extends EvaluationOutcome> {
  monitorId: string;
  at: Date;
  /** Evaluation duration, stored as the result latency. */
  latencyMs: number;
  /** Runs inside the monitor's lock and transaction with the locked monitor (updates group state); null skips the monitor. */
  step: (m: Monitor, tx: Tx) => Promise<T | null>;
}

export interface IngestedEvaluation<T> extends Ingested {
  outcome: T;
  inMaintenance: boolean;
}

/**
 * Records a telemetry monitor evaluation as a check result on the "query" location and updates
 * the monitor status: down when an alert is confirmed (failure threshold), degraded for warnings,
 * up when OK and pending while no group has data. The caller handles alerts and notifications
 * (handleTransition) after the commit.
 */
async function ingestEvaluationCore<T extends EvaluationOutcome>(ctx: Ctx, input: EvaluationInput<T>): Promise<IngestedEvaluation<T> | null> {
  const { monitorId, at } = input;
  const latency = Math.max(0, Math.round(input.latencyMs));
  const inMaintenance = await ctx.maintenance.isUnderMaintenance(monitorId);
  const res = await ctx.mutex.run(`monitor:${monitorId}`, () =>
    ctx.db.transaction(async (tx): Promise<IngestedEvaluation<T> | null> => {
      const [m] = await tx.select().from(monitors).where(eq(monitors.id, monitorId)).for('update');
      if (!m || !m.enabled) return null;
      const outcome = await input.step(m, tx);
      if (!outcome) return null;
      const resultStatus: ResultStatus = outcome.level === 'alert' ? 'down' : 'up';
      const message = outcome.message.slice(0, 1000);
      await recordCheck(tx, { monitorId, locationId: QUERY_LOCATION_ID, status: resultStatus, latencyMs: latency, message, details: outcome.details, at });
      const { next } = await updateLocation(tx, m, QUERY_LOCATION_ID, { status: resultStatus, latencyMs: latency, message, at });
      let status: MonitorStatus;
      if (next.status === 'down') status = 'down';
      else if (outcome.level === 'alert') status = next.status === 'pending' ? 'pending' : outcome.warning ? 'degraded' : 'up';
      else status = outcome.level === 'warn' ? 'degraded' : outcome.level === 'no_data' ? 'pending' : 'up';
      if (inMaintenance) status = 'maintenance';
      const prevStatus = m.status as MonitorStatus;
      const changed = await saveStatus(tx, m, status, message, at, { lastLatencyMs: latency });
      return { monitor: m, prevStatus, status, message, changed, outcome, inMaintenance };
    }),
  );
  if (!res) return null;
  announce(ctx, res, { locationId: QUERY_LOCATION_ID, status: res.outcome.level === 'alert' ? 'down' : 'up', latencyMs: latency, at });
  return res;
}

export function ingestEvaluation<T extends EvaluationOutcome>(ctx: Ctx, input: EvaluationInput<T>): Promise<IngestedEvaluation<T> | null> {
  return withDbLane('core', false, () => ingestEvaluationCore(ctx, input));
}

/** The name of a monitor this one depends on that is down (alerts are suppressed meanwhile). */
export async function downDependency(ctx: Ctx, m: Monitor): Promise<string | null> {
  if (!m.dependsOn.length) return null;
  const deps = await ctx.db
    .select({ name: monitors.name, status: monitors.status })
    .from(monitors)
    .where(inArray(monitors.id, m.dependsOn));
  return deps.find((d) => d.status === 'down')?.name ?? null;
}

export async function queueMonitorNotification(
  ctx: Ctx,
  m: Monitor,
  state: 'down' | 'up' | 'degraded' | 'reminder',
  message: string,
  downSince?: Date | null,
): Promise<number> {
  if (!m.channelIds.length) return 0;
  const chs = await ctx.db
    .select({ id: channels.id })
    .from(channels)
    .where(and(inArray(channels.id, m.channelIds), eq(channels.enabled, true)));
  if (!chs.length) return 0;
  const payload = { state, message, downSince: downSince?.toISOString() ?? null };
  await ctx.db.insert(notifications).values(chs.map((c) => ({ kind: 'monitor', monitorId: m.id, channelId: c.id, payload })));
  ctx.wake.dispatcher();
  return chs.length;
}

export interface TransitionOptions {
  /**
   * The alert opened when the monitor goes down (default: "<name> is down" with the target);
   * null opens none (multi-alert query monitors alert per group).
   */
  alert?: { summary: string; details: string; severity?: Severity; meta?: Record<string, unknown> } | null;
  /** Channel notification text per state (default: the status message). */
  messages?: Partial<Record<'down' | 'up' | 'degraded' | 'reminder', string>>;
}

/** Opens or resolves the monitor alert and notifies channels after a status change. */
export const handleTransition = coreOperation(async (
  ctx: Ctx,
  m: Monitor,
  prev: MonitorStatus,
  next: MonitorStatus,
  message: string,
  at: Date,
  opts: TransitionOptions = {},
): Promise<void> => {
  const text = (state: 'down' | 'up' | 'degraded' | 'reminder') => opts.messages?.[state] ?? message;
  const setNotified = (value: Date | null) => ctx.db.update(monitors).set({ lastNotifiedAt: value }).where(eq(monitors.id, m.id));
  const healthy = (s: MonitorStatus) => s === 'up' || s === 'degraded';

  if (healthy(next) && !healthy(prev) && m.autoResolve) await resolveMonitorAlerts(ctx, m.id, 'monitor recovery');

  if (next === 'down' && prev !== 'down') {
    const blocker = await downDependency(ctx, m);
    if (blocker) {
      ctx.log.info(`not alerting for "${m.name}": dependency "${blocker}" is down`);
      return;
    }
    if (m.serviceId && opts.alert !== null) {
      const target = monitorTarget(m);
      await createAlert(ctx, {
        serviceId: m.serviceId,
        monitorId: m.id,
        dedupKey: `monitor:${m.id}`,
        summary: opts.alert?.summary ?? `${m.name} is down`,
        details: opts.alert?.details ?? `${message}${target ? `\n\nTarget: ${target}` : ''}`,
        severity: opts.alert?.severity ?? (m.severity as Severity),
        source: 'monitor',
        meta: { monitorType: m.type, runbookUrl: m.runbookUrl, ...opts.alert?.meta },
      });
    }
    await queueMonitorNotification(ctx, m, 'down', text('down'));
    await setNotified(at);
  } else if (next === 'up' && prev !== 'up') {
    if (m.lastNotifiedAt) {
      await queueMonitorNotification(ctx, m, 'up', text('up'), prev === 'down' ? m.statusChangedAt : null);
      await setNotified(null);
    }
  } else if (next === 'degraded' && prev !== 'degraded' && prev !== 'pending' && prev !== 'maintenance') {
    await queueMonitorNotification(ctx, m, 'degraded', text('degraded'));
    await setNotified(at);
  } else if (
    prev === 'down' &&
    next === 'down' &&
    m.renotifyMinutes &&
    m.lastNotifiedAt &&
    at.getTime() - m.lastNotifiedAt.getTime() >= m.renotifyMinutes * 60_000
  ) {
    await queueMonitorNotification(ctx, m, 'reminder', text('reminder'), m.statusChangedAt);
    await setNotified(at);
  }
});
