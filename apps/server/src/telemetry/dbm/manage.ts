// Creating, changing and removing instances and data monitors (API, demo and tests share these).
import { and, eq } from 'drizzle-orm';
import { dbmInstances, dbmMonitorResults, dbmMonitors, services } from '../../db/schema';
import { pgErrorCode } from '../../db/client';
import { resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { badRequest, conflict, errorMessage, notFound } from '../../lib/util';
import { DBM_MONITOR_KINDS, type DbmInstanceInput, type DbmMonitorInput, type DbmMonitorKind } from '../../shared/dbm';
import { chosenLocation } from '../../runner/calls';
import { sealValue } from '../intake/secrets';
import { dropLive } from './collect';
import { normalizeOptions, type InstanceRow } from './instances';
import { clearMonitorAlert, monitorName, normalizeMonitorConfig, type MonitorRow } from './monitors';
import { parseConnectionString } from './source';

const NAME_TAKEN = 'An instance with this name already exists';

function parsedConnection(connectionString: string) {
  try {
    return parseConnectionString(connectionString);
  } catch (err) {
    throw badRequest(errorMessage(err));
  }
}

async function assertService(ctx: Ctx, serviceId: string | null | undefined): Promise<void> {
  if (!serviceId) return;
  const [found] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, serviceId));
  if (!found) throw notFound('Service');
}

async function uniqueName<T>(fn: () => Promise<T>, message: string): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (pgErrorCode(err) === '23505') throw conflict(message);
    throw err;
  }
}

export async function createInstance(ctx: Ctx, input: DbmInstanceInput & { connectionString: string }): Promise<InstanceRow> {
  const parsed = parsedConnection(input.connectionString);
  await assertService(ctx, input.serviceId);
  const locationId = await chosenLocation(ctx, input.locationId);
  const [row] = await uniqueName(
    () =>
      ctx.db
        .insert(dbmInstances)
        .values({
          name: input.name.trim(),
          engine: 'postgresql',
          host: parsed.host,
          port: parsed.port,
          database: parsed.database,
          username: parsed.username,
          connection: sealValue(ctx.secret, input.connectionString.trim()),
          locationId,
          env: input.env?.trim() || null,
          tags: input.tags ?? {},
          serviceId: input.serviceId ?? null,
          enabled: input.enabled ?? true,
          status: 'pending',
          options: normalizeOptions(input.options ?? {}) as unknown as Record<string, unknown>,
        })
        .returning(),
    NAME_TAKEN,
  );
  return row!;
}

/** Applies a partial change; a new connection string resets health and reconnects. */
export async function updateInstance(ctx: Ctx, id: string, patch: Partial<DbmInstanceInput>): Promise<InstanceRow | null> {
  const [current] = await ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, id));
  if (!current) return null;
  if (patch.serviceId !== undefined) await assertService(ctx, patch.serviceId);
  const set: Partial<typeof dbmInstances.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) set.name = patch.name.trim();
  if (patch.env !== undefined) set.env = patch.env?.trim() || null;
  if (patch.tags !== undefined) set.tags = patch.tags;
  if (patch.serviceId !== undefined) set.serviceId = patch.serviceId;
  if (patch.options !== undefined) set.options = normalizeOptions({ ...normalizeOptions(current.options), ...patch.options }) as unknown as Record<string, unknown>;
  const newConnection = patch.connectionString !== undefined && patch.connectionString.trim() !== '';
  if (patch.locationId !== undefined) set.locationId = await chosenLocation(ctx, patch.locationId);
  const reconnect = newConnection || (set.locationId !== undefined && set.locationId !== current.locationId);
  if (newConnection) {
    const parsed = parsedConnection(patch.connectionString!);
    Object.assign(set, {
      host: parsed.host,
      port: parsed.port,
      database: parsed.database,
      username: parsed.username,
      connection: sealValue(ctx.secret, patch.connectionString!.trim()),
    });
  }
  if (patch.enabled !== undefined) set.enabled = patch.enabled;
  if (reconnect || (patch.enabled === true && !current.enabled)) Object.assign(set, { status: 'pending', failures: 0, backoffUntil: null, lastError: null });
  const [row] = await uniqueName(() => ctx.db.update(dbmInstances).set(set).where(eq(dbmInstances.id, id)).returning(), NAME_TAKEN);
  if (reconnect || patch.enabled === false || patch.options !== undefined) await dropLive(ctx, id);
  return row ?? null;
}

/** Removes the instance with everything collected from it, resolving its open alerts. */
export async function deleteInstance(ctx: Ctx, id: string): Promise<boolean> {
  const alerting = await ctx.db.select().from(dbmMonitors).where(and(eq(dbmMonitors.instanceId, id), eq(dbmMonitors.state, 'alert')));
  for (const m of alerting) await clearMonitorAlert(ctx, m);
  const deleted = await ctx.db.delete(dbmInstances).where(eq(dbmInstances.id, id)).returning();
  await dropLive(ctx, id);
  const row = deleted[0];
  if (row?.serviceId && row.failures > 0) await resolveServiceAlerts(ctx, row.serviceId, `dbm:${row.id}:health`, 'Database instance removed').catch(() => 0);
  return deleted.length > 0;
}

// ------------------------------------------------------------------------------ monitors

function monitorColumn(kind: DbmMonitorKind, column: string | null | undefined): string | null {
  const c = column?.trim() || null;
  if ((kind === 'freshness' || kind === 'null_rate') && !c) throw badRequest(kind === 'freshness' ? 'Pick the timestamp column that shows when rows arrive' : 'Pick the column to watch');
  return kind === 'freshness' || kind === 'null_rate' ? c : null;
}

function checkConfig(kind: DbmMonitorKind, config: ReturnType<typeof normalizeMonitorConfig>): void {
  if (kind === 'volume' && config.minRows != null && config.maxRows != null && config.minRows > config.maxRows) throw badRequest('minRows must not exceed maxRows');
}

export async function createMonitor(ctx: Ctx, input: DbmMonitorInput): Promise<MonitorRow> {
  if (!(DBM_MONITOR_KINDS as readonly string[]).includes(input.kind)) throw badRequest('Unknown monitor kind');
  const [instance] = await ctx.db.select({ id: dbmInstances.id }).from(dbmInstances).where(eq(dbmInstances.id, input.instanceId));
  if (!instance) throw notFound('Database instance');
  await assertService(ctx, input.serviceId);
  const schema = input.schema?.trim() || 'public';
  const table = input.table.trim();
  const column = monitorColumn(input.kind, input.column);
  const config = normalizeMonitorConfig(input.kind, input.config ?? {});
  checkConfig(input.kind, config);
  const [row] = await ctx.db
    .insert(dbmMonitors)
    .values({
      instanceId: input.instanceId,
      name: input.name?.trim() || monitorName(input.kind, schema, table, column),
      database: input.database?.trim() || null,
      schemaName: schema,
      tableName: table,
      kind: input.kind,
      columnName: column,
      config: config as unknown as Record<string, unknown>,
      intervalSec: input.intervalSec ?? 300,
      severity: input.severity ?? 'warning',
      serviceId: input.serviceId ?? null,
      channelIds: input.channelIds ?? [],
      enabled: input.enabled ?? true,
    })
    .returning();
  return row!;
}

/** Changing what is watched (table, column, kind) starts over: state, history-based band and columns. */
export async function updateMonitor(ctx: Ctx, id: string, patch: Partial<DbmMonitorInput>): Promise<MonitorRow | null> {
  const [current] = await ctx.db.select().from(dbmMonitors).where(eq(dbmMonitors.id, id));
  if (!current) return null;
  if (patch.serviceId !== undefined) await assertService(ctx, patch.serviceId);
  const kind = (patch.kind ?? current.kind) as DbmMonitorKind;
  if (!(DBM_MONITOR_KINDS as readonly string[]).includes(kind)) throw badRequest('Unknown monitor kind');
  const schema = patch.schema !== undefined ? patch.schema.trim() || 'public' : current.schemaName;
  const table = patch.table !== undefined ? patch.table.trim() : current.tableName;
  const column = monitorColumn(kind, patch.column !== undefined ? patch.column : current.columnName);
  const config = normalizeMonitorConfig(kind, patch.config !== undefined ? patch.config : current.config);
  checkConfig(kind, config);
  const database = patch.database !== undefined ? patch.database?.trim() || null : current.database;
  const target = kind !== current.kind || schema !== current.schemaName || table !== current.tableName || column !== current.columnName || database !== current.database;
  const moved = patch.serviceId !== undefined && patch.serviceId !== current.serviceId;
  const [row] = await ctx.db
    .update(dbmMonitors)
    .set({
      ...(patch.name !== undefined ? { name: patch.name.trim() || monitorName(kind, schema, table, column) } : {}),
      database,
      schemaName: schema,
      tableName: table,
      kind,
      columnName: column,
      config: config as unknown as Record<string, unknown>,
      ...(patch.intervalSec !== undefined ? { intervalSec: patch.intervalSec } : {}),
      ...(patch.severity !== undefined ? { severity: patch.severity } : {}),
      ...(patch.serviceId !== undefined ? { serviceId: patch.serviceId } : {}),
      ...(patch.channelIds !== undefined ? { channelIds: patch.channelIds } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.enabled === false ? { state: 'no_data' } : {}),
      // The alert moves with the service: resolved on the old one below, paged on the next failing check.
      ...(moved && current.state === 'alert' ? { state: 'no_data' } : {}),
      ...(target ? { state: 'no_data', columns: [], lastValue: null, lastLow: null, lastHigh: null, lastMessage: null, lastChangeAt: null, lastCheckedAt: null } : {}),
      updatedAt: new Date(),
    })
    .where(eq(dbmMonitors.id, id))
    .returning();
  if (target) await ctx.db.delete(dbmMonitorResults).where(eq(dbmMonitorResults.monitorId, id));
  if (target || patch.enabled === false || moved) await clearMonitorAlert(ctx, current);
  return row ?? null;
}

export async function deleteMonitor(ctx: Ctx, id: string): Promise<boolean> {
  const deleted = await ctx.db.delete(dbmMonitors).where(eq(dbmMonitors.id, id)).returning();
  if (deleted[0]) await clearMonitorAlert(ctx, deleted[0]);
  return deleted.length > 0;
}
