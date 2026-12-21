// Background work of the plugin platform: every instance reconciles its loaded plugins with the
// database (installs, upgrades and setting changes made elsewhere) and stops idle sandboxes; the
// leader prunes old logs, usage and expired storage, and applies registry updates to plugins with
// an auto-update channel (never ones that ask for new permissions: those wait for an admin).
import { and, eq, isNotNull, lt, sql } from 'drizzle-orm';
import { pluginKv, pluginLogs, pluginUsage } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { getPluginManager } from './manager';
import { autoUpdateTarget, fetchFromRegistry } from './registry';

const LOG_RETENTION_MS = 7 * 86_400_000;
const LOGS_PER_PLUGIN = 5000;
const USAGE_RETENTION_MS = 30 * 86_400_000;

/** Deletes plugin logs older than a week (and beyond 5000 per plugin), old usage and expired storage. */
export async function prunePluginData(ctx: Ctx, now = Date.now()): Promise<{ logs: number; usage: number; kv: number }> {
  const logs = await ctx.db
    .delete(pluginLogs)
    .where(lt(pluginLogs.createdAt, new Date(now - LOG_RETENTION_MS)))
    .returning({ id: pluginLogs.id });
  let trimmed = 0;
  const heavy = await ctx.db
    .select({ pluginId: pluginLogs.pluginId, n: sql<number>`count(*)` })
    .from(pluginLogs)
    .groupBy(pluginLogs.pluginId)
    .having(sql`count(*) > ${LOGS_PER_PLUGIN}`);
  for (const h of heavy) {
    const [cut] = await ctx.db
      .select({ id: pluginLogs.id })
      .from(pluginLogs)
      .where(eq(pluginLogs.pluginId, h.pluginId))
      .orderBy(sql`${pluginLogs.id} desc`)
      .offset(LOGS_PER_PLUGIN - 1)
      .limit(1);
    if (!cut) continue;
    const res = await ctx.db
      .delete(pluginLogs)
      .where(and(eq(pluginLogs.pluginId, h.pluginId), lt(pluginLogs.id, cut.id)))
      .returning({ id: pluginLogs.id });
    trimmed += res.length;
  }
  const usage = await ctx.db
    .delete(pluginUsage)
    .where(lt(pluginUsage.hour, new Date(now - USAGE_RETENTION_MS)))
    .returning({ pluginId: pluginUsage.pluginId });
  const kv = await ctx.db
    .delete(pluginKv)
    .where(and(isNotNull(pluginKv.expiresAt), lt(pluginKv.expiresAt, new Date(now))))
    .returning({ key: pluginKv.key });
  return { logs: logs.length + trimmed, usage: usage.length, kv: kv.length };
}

/** Updates skipped because they need an admin (logged once per version). */
const skipped = new Set<string>();

/** Installs newer registry versions within each plugin's auto-update channel. */
export async function autoUpdatePlugins(ctx: Ctx): Promise<Array<{ id: string; from: string; to: string }>> {
  const m = getPluginManager(ctx);
  await m.ready();
  const done: Array<{ id: string; from: string; to: string }> = [];
  for (const c of await m.autoUpdateCandidates()) {
    if (c.mode === 'off' || !c.source.registry) continue;
    try {
      const target = await autoUpdateTarget(ctx, c.source.registry, c.id, c.version, c.mode);
      if (!target) continue;
      const key = `${c.id}@${target.version}`;
      if (skipped.has(key)) continue;
      const { buf, source } = await fetchFromRegistry(ctx, c.source.registry, c.id, target.version);
      const review = await m.review(buf, source);
      const added = review.upgrade?.addedPermissions ?? [];
      const reason =
        review.blockers[0] ??
        (review.needsTrust ? 'it is signed by a key this server does not trust' : null) ??
        (added.length ? `it asks for new permissions (${added.map((l) => l.text).join('; ')})` : null);
      if (reason) {
        skipped.add(key);
        m.activity.log(c.id, 'warn', `Version ${target.version} was not installed automatically: ${reason}. Review it in Plugins.`);
        continue;
      }
      await m.install({ token: review.token, autoApprove: true }, { id: null });
      m.activity.log(c.id, 'info', `Updated automatically from ${c.version} to ${target.version} (${c.mode} updates)`);
      done.push({ id: c.id, from: c.version, to: target.version });
    } catch (err) {
      ctx.log.warn(`Auto-update of plugin ${c.id} failed: ${errorMessage(err)}`);
    }
  }
  return done;
}

export const pluginsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'plugins-reconcile', intervalMs: 5000, leaderOnly: false, firstDelayMs: 5000, fn: () => getPluginManager(ctx).tick() },
    { name: 'plugins-prune', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 90_000, fn: () => prunePluginData(ctx) },
    { name: 'plugins-auto-update', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 120_000, fn: () => autoUpdatePlugins(ctx) },
  ],
  services: () => [],
};
