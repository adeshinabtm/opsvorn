// SQL monitors: a query evaluated on an interval; a threshold on one numeric column, per group of
// rows, pages a service. Each breaching group is its own alert (dedup key sql:<monitorId>:<group>)
// that resolves when the group recovers or disappears from the result. The alert's monitor_id stays
// null (it refers to synthetic monitors); the SQL monitor id is in the dedup key and alert meta.
import { and, asc, eq, lte, ne, sql } from 'drizzle-orm';
import { alerts, explorerMonitors, users } from '../../db/schema';
import { createAlert, resolveAlert } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { Role, Severity } from '../../shared/types';
import { NIL_UUID, runSqlQuery, type SqlQueryResult } from './execute';

export type MonitorRow = typeof explorerMonitors.$inferSelect;
export const MONITOR_OPS = ['>', '>=', '<', '<=', '=', '!='] as const;
export type MonitorOp = (typeof MONITOR_OPS)[number];
export type MonitorStatus = 'pending' | 'ok' | 'alert' | 'error' | 'disabled';

/** Most groups paged by one evaluation; the rest are reported in the monitor state. */
export const MAX_ALERT_GROUPS = 50;
export const MIN_INTERVAL_SECONDS = 30;
const MONITOR_ROW_LIMIT = 5000;

export interface GroupState {
  value: number | null;
  alerting: boolean;
  since: string;
  labels: Record<string, string>;
  alertId?: number;
}

export interface MonitorState {
  groups: Record<string, GroupState>;
  rows: number;
  breaching: number;
  /** Breaching groups left unpaged because of MAX_ALERT_GROUPS. */
  suppressed?: number;
  evaluatedAt: string;
  elapsedMs: number;
}

export function compare(value: number, op: string, threshold: number): boolean {
  switch (op) {
    case '>':
      return value > threshold;
    case '>=':
      return value >= threshold;
    case '<':
      return value < threshold;
    case '<=':
      return value <= threshold;
    case '=':
      return value === threshold;
    case '!=':
      return value !== threshold;
    default:
      return false;
  }
}

export function dedupKeyFor(monitorId: string, group: string): string {
  return `sql:${monitorId}:${group}`.slice(0, 255);
}

function fmt(v: number | null): string {
  if (v === null) return 'no value';
  return Number.isInteger(v) ? v.toLocaleString('en-US') : (Math.round(v * 1000) / 1000).toLocaleString('en-US');
}

export interface GroupValue {
  key: string;
  labels: Record<string, string>;
  value: number | null;
  breach: boolean;
}

/** The value per group of a result, and whether it breaches the threshold. */
export function groupValues(m: Pick<MonitorRow, 'valueColumn' | 'groupColumns' | 'op' | 'threshold'>, result: Pick<SqlQueryResult, 'columns' | 'rows'>): GroupValue[] {
  const names = result.columns.map((c) => c.name);
  const vi = names.indexOf(m.valueColumn);
  if (vi < 0) throw new Error(`The query has no column named ${m.valueColumn} (it returns ${names.join(', ') || 'no columns'})`);
  const gi = m.groupColumns.map((g) => {
    const i = names.indexOf(g);
    if (i < 0) throw new Error(`The query has no group column named ${g}`);
    return i;
  });
  const out = new Map<string, GroupValue>();
  for (const row of result.rows) {
    const labels = Object.fromEntries(m.groupColumns.map((g, k) => [g, row[gi[k]!] === null ? '' : String(row[gi[k]!])]));
    const key = gi.length ? m.groupColumns.map((g) => labels[g]).join(' / ') : '*';
    const raw = row[vi];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : raw === null || raw === undefined || raw === '' ? null : Number.isFinite(Number(raw)) ? Number(raw) : null;
    const breach = value !== null && compare(value, m.op, m.threshold);
    const prev = out.get(key);
    // repeated groups: keep the worst value
    if (!prev || (breach && !prev.breach)) out.set(key, { key, labels, value, breach });
  }
  return [...out.values()];
}

async function runAs(ctx: Ctx, ownerId: string | null): Promise<{ role: Role; userId: string }> {
  if (!ownerId) return { role: 'viewer', userId: NIL_UUID };
  const [u] = await ctx.db.select({ role: users.role }).from(users).where(eq(users.id, ownerId));
  return u ? { role: u.role as Role, userId: ownerId } : { role: 'viewer', userId: NIL_UUID };
}

/** Runs the monitor's query over its window, without side effects (preview and evaluation). */
export async function runMonitorQuery(ctx: Ctx, m: Pick<MonitorRow, 'id' | 'sql' | 'params' | 'rangeMinutes' | 'ownerId'>, now = Date.now(), queueMs = 0): Promise<SqlQueryResult> {
  return runSqlQuery(ctx, {
    sql: m.sql,
    params: m.params,
    from: now - m.rangeMinutes * 60_000,
    to: now,
    limit: MONITOR_ROW_LIMIT,
    ...(await runAs(ctx, m.ownerId)),
    source: 'monitor',
    entityId: m.id || null,
    audit: false,
    queueMs,
    timeoutMs: 60_000,
    now,
  });
}

/** Resolves every open alert of the monitor (deleted, disabled or moved to another service). */
export async function resolveMonitorAlerts(ctx: Ctx, m: Pick<MonitorRow, 'id' | 'serviceId'>, reason: string): Promise<number> {
  const prefix = `sql:${m.id}:`;
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.serviceId, m.serviceId), sql`substr(${alerts.dedupKey}, 1, ${prefix.length}) = ${prefix}`, ne(alerts.status, 'resolved')));
  for (const { id } of open) await resolveAlert(ctx, id, { via: reason, name: 'Opsvorn' });
  return open.length;
}

async function resolveGroup(ctx: Ctx, m: MonitorRow, group: string, reason: string): Promise<void> {
  const key = dedupKeyFor(m.id, group);
  const open = await ctx.db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.serviceId, m.serviceId), eq(alerts.dedupKey, key), ne(alerts.status, 'resolved')));
  for (const { id } of open) await resolveAlert(ctx, id, { via: reason, name: 'Opsvorn' });
}

export interface EvaluateResult {
  status: MonitorStatus;
  state: MonitorState | null;
  error: string | null;
  paged: number;
  resolved: number;
}

/** Evaluates a monitor: pages newly breaching groups and resolves recovered ones. */
export async function evaluateMonitor(ctx: Ctx, m: MonitorRow, now = Date.now(), queueMs = 30_000): Promise<EvaluateResult> {
  const next = new Date(now + Math.max(MIN_INTERVAL_SECONDS, m.intervalSeconds) * 1000);
  const prev = (m.state as Partial<MonitorState>)?.groups ?? {};
  let values: GroupValue[];
  let result: SqlQueryResult;
  try {
    result = await runMonitorQuery(ctx, m, now, queueMs);
    values = groupValues(m, result);
  } catch (err) {
    const error = errorMessage(err).slice(0, 2000);
    await ctx.db.update(explorerMonitors).set({ status: 'error', lastError: error, lastRunAt: new Date(now), nextRunAt: next }).where(eq(explorerMonitors.id, m.id));
    return { status: 'error', state: null, error, paged: 0, resolved: 0 };
  }

  const at = new Date(now).toISOString();
  const groups: Record<string, GroupState> = {};
  let paged = 0;
  let resolved = 0;
  let suppressed = 0;
  // groups already paged keep their alert; new ones are paged worst first, up to MAX_ALERT_GROUPS
  const breaching = values
    .filter((v) => v.breach)
    .sort((a, b) => Number(!!prev[b.key]?.alerting) - Number(!!prev[a.key]?.alerting) || Math.abs((b.value ?? 0) - m.threshold) - Math.abs((a.value ?? 0) - m.threshold));
  const pageable = new Set(breaching.slice(0, MAX_ALERT_GROUPS).map((v) => v.key));
  for (const v of values) {
    const was = prev[v.key];
    if (v.breach && pageable.has(v.key)) {
      let alertId = was?.alerting ? was.alertId : undefined;
      if (!was?.alerting) {
        const where = v.key === '*' ? '' : ` for ${v.key}`;
        const { alert } = await createAlert(
          ctx,
          {
            serviceId: m.serviceId,
            summary: `${m.name}: ${m.valueColumn} is ${fmt(v.value)}${where} (threshold ${m.op} ${fmt(m.threshold)})`,
            details: [
              m.description,
              `SQL monitor ${m.name} evaluated over the last ${m.rangeMinutes} minutes.`,
              ...Object.entries(v.labels).map(([k, val]) => `${k}: ${val}`),
              `${m.valueColumn}: ${fmt(v.value)} (${m.op} ${fmt(m.threshold)})`,
              `Query:\n${m.sql}`,
            ]
              .filter(Boolean)
              .join('\n'),
            severity: m.severity as Severity,
            source: 'sql_monitor',
            dedupKey: dedupKeyFor(m.id, v.key),
            monitorId: null,
            meta: { sqlMonitorId: m.id, group: v.key, labels: v.labels, value: v.value, op: m.op, threshold: m.threshold, url: `/explorer/monitors/${m.id}` },
          },
          { via: 'sql_monitor', name: m.name },
        );
        alertId = alert.id;
        paged++;
      }
      groups[v.key] = { value: v.value, alerting: true, since: was?.alerting ? was.since : at, labels: v.labels, ...(alertId !== undefined ? { alertId } : {}) };
    } else {
      if (v.breach) suppressed++;
      if (was?.alerting) {
        await resolveGroup(ctx, m, v.key, `${m.name} recovered: ${m.valueColumn} is ${fmt(v.value)}`);
        resolved++;
      }
      groups[v.key] = { value: v.value, alerting: false, since: was && !was.alerting ? was.since : at, labels: v.labels };
    }
  }
  for (const [key, was] of Object.entries(prev)) {
    if (!was.alerting || groups[key]) continue;
    await resolveGroup(ctx, m, key, `${m.name} recovered: ${key === '*' ? 'the query returned no rows' : `${key} is no longer in the result`}`);
    resolved++;
  }
  const state: MonitorState = {
    groups,
    rows: result.rows.length,
    breaching: breaching.length,
    ...(suppressed ? { suppressed } : {}),
    evaluatedAt: at,
    elapsedMs: result.stats.elapsedMs,
  };
  const status: MonitorStatus = breaching.length ? 'alert' : 'ok';
  await ctx.db.update(explorerMonitors).set({ status, state: state as unknown as Record<string, unknown>, lastError: null, lastRunAt: new Date(now), nextRunAt: next }).where(eq(explorerMonitors.id, m.id));
  return { status, state, error: null, paged, resolved };
}

/** Evaluates the monitors that are due (runtime loop). */
export async function evaluateDueMonitors(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await ctx.db
    .select()
    .from(explorerMonitors)
    .where(and(eq(explorerMonitors.enabled, true), lte(explorerMonitors.nextRunAt, new Date(now))))
    .orderBy(asc(explorerMonitors.nextRunAt))
    .limit(20);
  for (const m of due) {
    try {
      await evaluateMonitor(ctx, m, now);
    } catch (err) {
      ctx.log.warn(`explorer: SQL monitor ${m.id} failed`, err);
      await ctx.db
        .update(explorerMonitors)
        .set({ status: 'error', lastError: errorMessage(err).slice(0, 2000), nextRunAt: new Date(now + Math.max(MIN_INTERVAL_SECONDS, m.intervalSeconds) * 1000) })
        .where(eq(explorerMonitors.id, m.id));
    }
  }
  return due.length;
}
