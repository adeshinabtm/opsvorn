// Data monitors on tables: freshness, volume, schema and null rate. Every check stores a result and
// moves the monitor's state; entering "alert" pages the service (createAlert) and notifies the
// monitor's channels, recovering resolves the alert. Schema changes also become change events.
import { and, desc, eq, inArray, isNotNull, lt } from 'drizzle-orm';
import { dbmInstances, dbmMonitorResults, dbmMonitors } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage, notFound } from '../../lib/util';
import { noticeMessage, notifyChannels } from '../../notify/send';
import {
  anomalyBand,
  DBM_MONITOR_LABELS,
  type DbmColumn,
  type DbmMonitor,
  type DbmMonitorConfig,
  type DbmMonitorKind,
  type DbmMonitorResult,
  type DbmMonitorState,
} from '../../shared/dbm';
import { recordChangeEvents } from '../intake/changes';
import { eachLimit, getLive, type Live } from './collect';
import { type InstanceRow, withTimeout } from './instances';
import type { DbmSource } from './source';

export type MonitorRow = typeof dbmMonitors.$inferSelect;

const MIN = 60_000;
const CHECK_TIMEOUT_MS = 60_000;
const HISTORY = 30;
/** How long a schema monitor shows "changed" after the columns changed. */
const CHANGED_FOR_MS = 24 * 60 * MIN;

export const MONITOR_DEFAULTS = { maxAgeMinutes: 60, sensitivity: 3, maxNullPct: 5 };

/** Config with the defaults of its kind; unknown keys are dropped. */
export function normalizeMonitorConfig(kind: DbmMonitorKind, raw: unknown): DbmMonitorConfig {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const pos = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const nonNeg = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const windowColumn = typeof o.windowColumn === 'string' && o.windowColumn.trim() ? o.windowColumn.trim() : null;
  const windowMinutes = windowColumn ? pos(o.windowMinutes) : null;
  switch (kind) {
    case 'freshness':
      return { maxAgeMinutes: pos(o.maxAgeMinutes) ?? MONITOR_DEFAULTS.maxAgeMinutes };
    case 'volume':
      return {
        sensitivity: pos(o.sensitivity) ?? MONITOR_DEFAULTS.sensitivity,
        minRows: nonNeg(o.minRows),
        maxRows: nonNeg(o.maxRows),
        estimate: o.estimate === true && !windowColumn,
        windowColumn: windowMinutes ? windowColumn : null,
        windowMinutes,
      };
    case 'null_rate':
      return { maxNullPct: nonNeg(o.maxNullPct) ?? MONITOR_DEFAULTS.maxNullPct, windowColumn: windowMinutes ? windowColumn : null, windowMinutes };
    case 'schema':
      return { alertOnChange: o.alertOnChange === true };
  }
}

export function toMonitor(row: MonitorRow, extra: { instanceName?: string; serviceName?: string | null } = {}): DbmMonitor {
  const kind = row.kind as DbmMonitorKind;
  return {
    id: row.id,
    instanceId: row.instanceId,
    ...(extra.instanceName !== undefined ? { instanceName: extra.instanceName } : {}),
    name: row.name,
    database: row.database,
    schema: row.schemaName,
    table: row.tableName,
    kind,
    column: row.columnName,
    config: normalizeMonitorConfig(kind, row.config),
    intervalSec: row.intervalSec,
    severity: row.severity as DbmMonitor['severity'],
    serviceId: row.serviceId,
    ...(extra.serviceName !== undefined ? { serviceName: extra.serviceName } : {}),
    channelIds: row.channelIds ?? [],
    enabled: row.enabled,
    state: row.state as DbmMonitorState,
    lastValue: row.lastValue,
    lastLow: row.lastLow,
    lastHigh: row.lastHigh,
    lastMessage: row.lastMessage,
    lastCheckedAt: row.lastCheckedAt?.getTime() ?? null,
    lastChangeAt: row.lastChangeAt?.getTime() ?? null,
    columns: (row.columns ?? []) as unknown as DbmColumn[],
    createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
}

/** Default name of a monitor: "Freshness of orders (created_at)". */
export function monitorName(kind: DbmMonitorKind, schema: string, table: string, column: string | null): string {
  const target = `${schema === 'public' ? '' : `${schema}.`}${table}`;
  return `${DBM_MONITOR_LABELS[kind]} of ${target}${column && kind !== 'volume' ? ` (${column})` : ''}`;
}

// ------------------------------------------------------------------------------ checks

const int = (n: number) => Math.round(n).toLocaleString('en-US');

export function fmtMinutes(min: number): string {
  if (min < 1) return `${Math.max(0, Math.round(min * 60))}s`;
  if (min < 90) return `${Math.round(min)}m`;
  const h = min / 60;
  if (h < 48) return `${h < 10 ? h.toFixed(1).replace(/\.0$/, '') : Math.round(h)}h`;
  return `${Math.round(h / 24)} days`;
}

interface Outcome {
  value: number | null;
  low: number | null;
  high: number | null;
  state: DbmMonitorState;
  message: string;
  columns?: DbmColumn[];
  changed?: boolean;
}

export function diffColumns(before: DbmColumn[], after: DbmColumn[]): { added: DbmColumn[]; removed: DbmColumn[]; changed: Array<{ name: string; from: string; to: string }> } {
  const prev = new Map(before.map((c) => [c.name, c]));
  const next = new Map(after.map((c) => [c.name, c]));
  const added = after.filter((c) => !prev.has(c.name));
  const removed = before.filter((c) => !next.has(c.name));
  const changed: Array<{ name: string; from: string; to: string }> = [];
  for (const c of after) {
    const p = prev.get(c.name);
    if (!p) continue;
    const desc = (x: DbmColumn) => `${x.type}${x.nullable ? '' : ' not null'}`;
    if (desc(p) !== desc(c)) changed.push({ name: c.name, from: desc(p), to: desc(c) });
  }
  return { added, removed, changed };
}

function describeDiff(d: ReturnType<typeof diffColumns>): string {
  const parts: string[] = [];
  if (d.added.length) parts.push(`added ${d.added.map((c) => `${c.name} (${c.type})`).join(', ')}`);
  if (d.removed.length) parts.push(`removed ${d.removed.map((c) => c.name).join(', ')}`);
  if (d.changed.length) parts.push(d.changed.map((c) => `${c.name} ${c.from} → ${c.to}`).join(', '));
  const text = parts.join('; ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

async function history(ctx: Ctx, monitorId: string, before: number): Promise<number[]> {
  const list = await ctx.db
    .select({ value: dbmMonitorResults.value })
    .from(dbmMonitorResults)
    .where(
      and(
        eq(dbmMonitorResults.monitorId, monitorId),
        lt(dbmMonitorResults.ts, new Date(before)),
        isNotNull(dbmMonitorResults.value),
        inArray(dbmMonitorResults.state, ['ok', 'alert', 'learning']),
      ),
    )
    .orderBy(desc(dbmMonitorResults.ts))
    .limit(HISTORY);
  return list.map((r) => r.value!).reverse();
}

async function check(ctx: Ctx, m: MonitorRow, source: DbmSource, database: string, config: DbmMonitorConfig, now: number): Promise<Outcome> {
  const { schemaName: schema, tableName: table, columnName: column } = m;
  const window = config.windowColumn && config.windowMinutes ? { windowColumn: config.windowColumn, windowMinutes: config.windowMinutes } : {};
  const inWindow = config.windowMinutes ? ` in the last ${fmtMinutes(config.windowMinutes)}` : '';
  switch (m.kind as DbmMonitorKind) {
    case 'freshness': {
      if (!column) throw new Error('Pick the timestamp column that shows when rows arrive');
      const max = config.maxAgeMinutes ?? MONITOR_DEFAULTS.maxAgeMinutes;
      const newest = await source.newest(database, schema, table, column);
      if (newest === null) return { value: null, low: null, high: max, state: 'no_data', message: `${table} has no rows` };
      const age = Math.max(0, (now - newest) / MIN);
      const late = age > max;
      return { value: age, low: null, high: max, state: late ? 'alert' : 'ok', message: `Newest ${column} is ${fmtMinutes(age)} old${late ? ` (limit ${fmtMinutes(max)})` : ''}` };
    }
    case 'volume': {
      const count = await source.rowCount(database, schema, table, { estimate: config.estimate === true, ...window });
      const band = anomalyBand(await history(ctx, m.id, now), config.sensitivity ?? MONITOR_DEFAULTS.sensitivity);
      const what = `${int(count)} ${config.estimate ? 'rows (estimate)' : 'rows'}${inWindow}`;
      const min = config.minRows ?? null;
      const max = config.maxRows ?? null;
      if (min !== null && count < min) return { value: count, low: band?.low ?? min, high: band?.high ?? max, state: 'alert', message: `${what}, below the minimum of ${int(min)}` };
      if (max !== null && count > max) return { value: count, low: band?.low ?? min, high: band?.high ?? max, state: 'alert', message: `${what}, above the maximum of ${int(max)}` };
      if (!band) return { value: count, low: min, high: max, state: 'learning', message: `${what}; learning the normal range` };
      const outside = count < band.low ? 'below' : count > band.high ? 'above' : null;
      return {
        value: count,
        low: band.low,
        high: band.high,
        state: outside ? 'alert' : 'ok',
        message: `${what}${outside ? `, ${outside} the expected ${int(band.low)}–${int(band.high)}` : `; expected ${int(band.low)}–${int(band.high)}`}`,
      };
    }
    case 'null_rate': {
      if (!column) throw new Error('Pick the column to watch');
      const max = config.maxNullPct ?? MONITOR_DEFAULTS.maxNullPct;
      const { total, nulls } = await source.nullCount(database, schema, table, column, window);
      if (total === 0) return { value: null, low: null, high: max, state: 'no_data', message: `No rows${inWindow}` };
      const pct = (100 * nulls) / total;
      const over = pct > max;
      return {
        value: pct,
        low: null,
        high: max,
        state: over ? 'alert' : 'ok',
        message: `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}% of ${int(total)} rows${inWindow} have no ${column}${over ? ` (limit ${max}%)` : ''}`,
      };
    }
    case 'schema': {
      const cols = await source.columns(database, schema, table);
      if (!cols.length) throw new Error(`relation "${schema}.${table}" does not exist`);
      const before = (m.columns ?? []) as unknown as DbmColumn[];
      if (!before.length) return { value: cols.length, low: null, high: null, state: 'ok', message: `Watching ${cols.length} columns`, columns: cols };
      const d = diffColumns(before, cols);
      if (d.added.length || d.removed.length || d.changed.length) return { value: cols.length, low: null, high: null, state: 'changed', message: describeDiff(d), columns: cols, changed: true };
      if (m.lastChangeAt && now - m.lastChangeAt.getTime() < CHANGED_FOR_MS) return { value: cols.length, low: null, high: null, state: 'changed', message: m.lastMessage ?? 'Columns changed' };
      return { value: cols.length, low: null, high: null, state: 'ok', message: `${cols.length} columns, unchanged` };
    }
  }
}

// ------------------------------------------------------------------------------ running

export interface MonitorRunOptions {
  now?: number;
  /** The demo backfill brings its own connection and clock. */
  live?: Live;
  instance?: InstanceRow;
  /** Store results without paging or notifying (history backfill). */
  quiet?: boolean;
}

const dedupKeyOf = (m: Pick<MonitorRow, 'id'>) => `dbm:monitor:${m.id}`;

/** Pages the monitor's service about its current failure (deduplicated with any open alert). */
export async function raiseMonitorAlert(ctx: Ctx, m: MonitorRow, instance: InstanceRow, message: string): Promise<boolean> {
  const serviceId = m.serviceId ?? instance.serviceId;
  if (!serviceId) return false;
  const kind = m.kind as DbmMonitorKind;
  const target = `${m.schemaName}.${m.tableName}`;
  await createAlert(ctx, {
    serviceId,
    summary: `${DBM_MONITOR_LABELS[kind]}: ${target} on ${instance.name}: ${message}`,
    details: `Data monitor "${m.name}" on ${instance.name} (${m.database || instance.database}): ${message}.\n\n${ctx.config.baseUrl.replace(/\/$/, '')}/databases/monitors/${m.id}`,
    severity: m.severity as 'critical' | 'high' | 'warning' | 'info',
    source: 'dbm',
    dedupKey: dedupKeyOf(m),
    meta: { dbmMonitorId: m.id, dbmInstanceId: instance.id, table: target, kind },
  });
  return true;
}

/** Resolves the monitor's open alert, if any (monitor deleted, disabled or pointed elsewhere). */
export async function clearMonitorAlert(ctx: Ctx, m: MonitorRow): Promise<void> {
  if (m.state !== 'alert') return;
  let serviceId = m.serviceId;
  if (!serviceId) {
    const [instance] = await ctx.db.select({ serviceId: dbmInstances.serviceId }).from(dbmInstances).where(eq(dbmInstances.id, m.instanceId));
    serviceId = instance?.serviceId ?? null;
  }
  if (serviceId) await resolveServiceAlerts(ctx, serviceId, dedupKeyOf(m), 'dbm monitor changed').catch(() => 0);
}

async function notify(ctx: Ctx, m: MonitorRow, instance: InstanceRow, state: 'down' | 'up' | 'degraded', title: string, text: string): Promise<void> {
  const ids = m.channelIds ?? [];
  if (!ids.length) return;
  const msg = noticeMessage(ctx, {
    title,
    text,
    url: `/databases/monitors/${m.id}`,
    state,
    severity: state === 'up' ? 'info' : (m.severity as 'critical' | 'high' | 'warning' | 'info'),
    fields: [
      { name: 'Instance', value: instance.name },
      { name: 'Table', value: `${m.schemaName}.${m.tableName}` },
    ],
    dedupKey: dedupKeyOf(m),
  });
  const results = await notifyChannels(ctx, ids, msg);
  for (const r of results) if (!r.ok && !r.skipped) ctx.log.warn('dbm: monitor notification failed', { monitor: m.name, channel: r.name, error: r.error });
}

/** Runs one check now, stores its result and acts on state changes. */
export async function runMonitor(ctx: Ctx, m: MonitorRow, opts: MonitorRunOptions = {}): Promise<DbmMonitorResult> {
  const now = opts.now ?? Date.now();
  const instance = opts.instance ?? (await ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, m.instanceId)))[0];
  if (!instance) throw notFound('Database instance');
  const database = m.database || instance.database;
  const config = normalizeMonitorConfig(m.kind as DbmMonitorKind, m.config);
  let out: Outcome;
  try {
    const live = opts.live ?? getLive(ctx, instance);
    out = await withTimeout(check(ctx, m, live.source, database, config, now), CHECK_TIMEOUT_MS, 'The check');
  } catch (err) {
    out = { value: null, low: null, high: null, state: 'error', message: errorMessage(err).slice(0, 500) };
  }
  const result: DbmMonitorResult = { ts: now, value: out.value, low: out.low, high: out.high, state: out.state, message: out.message };
  await ctx.db.insert(dbmMonitorResults).values({ monitorId: m.id, ts: new Date(now), value: out.value, low: out.low, high: out.high, state: out.state, message: out.message }).onConflictDoNothing();

  const prev = m.state as DbmMonitorState;
  const transition = out.changed === true || (m.kind !== 'schema' && prev !== out.state);
  await ctx.db
    .update(dbmMonitors)
    .set({
      state: out.state,
      lastValue: out.value,
      lastLow: out.low,
      lastHigh: out.high,
      lastMessage: out.message,
      lastCheckedAt: new Date(now),
      ...(transition ? { lastChangeAt: new Date(now) } : {}),
      ...(out.columns ? { columns: out.columns as unknown as Array<Record<string, unknown>> } : {}),
    })
    .where(eq(dbmMonitors.id, m.id));

  const target = `${m.schemaName}.${m.tableName}`;
  if (out.changed) {
    await recordChangeEvents(ctx, [
      {
        timestamp: now,
        kind: 'config',
        title: `Schema change on ${target} (${instance.name})`,
        text: out.message,
        env: instance.env,
        tags: { source: 'dbm', instance: instance.name, table: target },
        source: 'dbm',
        url: `/databases/monitors/${m.id}`,
        alertType: 'warning',
        dedupKey: `dbm:schema:${m.id}:${now}`,
      },
    ]).catch((err) => ctx.log.warn('dbm: schema change event failed', { monitor: m.name, error: errorMessage(err) }));
  }
  if (opts.quiet) return result;

  try {
    const title = `${DBM_MONITOR_LABELS[m.kind as DbmMonitorKind]}: ${target} on ${instance.name}`;
    if (out.changed) {
      await notify(ctx, m, instance, 'degraded', title, out.message);
      if (config.alertOnChange) await raiseMonitorAlert(ctx, m, instance, out.message);
    } else if (out.state === 'alert' && prev !== 'alert') {
      await raiseMonitorAlert(ctx, m, instance, out.message);
      await notify(ctx, m, instance, 'down', title, out.message);
    } else if (out.state === 'ok' && prev !== 'ok' && m.kind !== 'schema') {
      // Not only alert → ok: an alert also stays open through failed checks (alert → error → ok).
      const serviceId = m.serviceId ?? instance.serviceId;
      const resolved = serviceId ? await resolveServiceAlerts(ctx, serviceId, dedupKeyOf(m), 'dbm monitor recovered') : 0;
      if (prev === 'alert' || resolved > 0) await notify(ctx, m, instance, 'up', title, out.message);
    }
  } catch (err) {
    ctx.log.warn('dbm: monitor alerting failed', { monitor: m.name, error: errorMessage(err) });
  }
  return result;
}

/** Loop pass: every enabled monitor whose interval has elapsed, on instances that are not backing off. */
export async function monitorsDue(ctx: Ctx): Promise<number> {
  const list = await ctx.db
    .select({ m: dbmMonitors, instance: dbmInstances })
    .from(dbmMonitors)
    .innerJoin(dbmInstances, eq(dbmInstances.id, dbmMonitors.instanceId))
    .where(and(eq(dbmMonitors.enabled, true), eq(dbmInstances.enabled, true)));
  const now = Date.now();
  const due = list.filter(
    ({ m, instance }) =>
      (!instance.backoffUntil || instance.backoffUntil.getTime() <= now) && (!m.lastCheckedAt || now - m.lastCheckedAt.getTime() >= m.intervalSec * 1000 - 2000),
  );
  await eachLimit(due, 4, ({ m, instance }) =>
    runMonitor(ctx, m, { instance }).catch((err) => ctx.log.warn('dbm: monitor check failed', { monitor: m.name, error: errorMessage(err) })),
  );
  return due.length;
}
