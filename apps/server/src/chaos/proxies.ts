// Fault-injection proxy listeners that live inside the Opsvorn server (routes on the built-in location).
// Traffic passes straight through until an experiment applies a rule; listeners stay up between runs.
import { eq } from 'drizzle-orm';
import { chaosProxyRoutes } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage, notFound } from '../lib/util';
import { PROXY_NEEDS_LOCATION } from '../shared/chaos';
import type { RouteSpec } from './faults/proxy';
import { createProxy, type FaultableProxy } from './proxy-core';

interface Entry {
  key: string;
  route: RouteSpec;
  proxy: FaultableProxy | null;
  error: string | null;
}

export interface ProxyStatus {
  listening: boolean;
  port: number | null;
  error: string | null;
  activeFaults: number;
}

const managers = new WeakMap<Ctx, Map<string, Entry>>();

function entries(ctx: Ctx): Map<string, Entry> {
  let m = managers.get(ctx);
  if (!m) managers.set(ctx, (m = new Map()));
  return m;
}

const keyOf = (r: RouteSpec) => `${r.protocol}|${r.listenHost}|${r.listenPort}`;

export function routeSpec(row: typeof chaosProxyRoutes.$inferSelect): RouteSpec {
  return { id: row.id, name: row.name, protocol: row.protocol as 'http' | 'tcp', listenHost: row.listenHost, listenPort: row.listenPort, upstream: row.upstream };
}

async function open(ctx: Ctx, route: RouteSpec): Promise<Entry> {
  const map = entries(ctx);
  const key = keyOf(route);
  const current = map.get(route.id);
  if (current?.proxy && current.key === key) {
    current.proxy.setUpstream(route.upstream);
    current.route = route;
    return current;
  }
  if (current?.proxy) await current.proxy.close().catch(() => undefined);
  const entry: Entry = { key, route, proxy: null, error: null };
  map.set(route.id, entry);
  const proxy = createProxy(route.protocol, route.upstream);
  try {
    await proxy.listen(route.listenPort, route.listenHost);
    entry.proxy = proxy;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    entry.error = code === 'EADDRINUSE' ? `Port ${route.listenPort} on ${route.listenHost} is already in use` : errorMessage(err);
    ctx.log.warn(`chaos proxy "${route.name}" could not listen: ${entry.error}`);
  }
  return entry;
}

async function drop(ctx: Ctx, routeId: string): Promise<void> {
  const map = entries(ctx);
  const entry = map.get(routeId);
  map.delete(routeId);
  await entry?.proxy?.close().catch(() => undefined);
}

/** Opens, reconfigures or closes one route's listener to match the database. */
export async function syncServerProxy(ctx: Ctx, routeId: string): Promise<void> {
  const [row] = await ctx.db.select().from(chaosProxyRoutes).where(eq(chaosProxyRoutes.id, routeId));
  if (!row || !row.enabled || row.locationId !== ctx.config.locationId || ctx.config.organization) return drop(ctx, routeId);
  await open(ctx, routeSpec(row));
}

/** Matches every built-in listener to the database (startup and periodic retry of failed binds). */
export async function syncServerProxies(ctx: Ctx): Promise<void> {
  const rows = await ctx.db.select().from(chaosProxyRoutes).where(eq(chaosProxyRoutes.locationId, ctx.config.locationId));
  const wanted = new Map(rows.filter((r) => r.enabled && !ctx.config.organization).map((r) => [r.id, routeSpec(r)]));
  for (const id of [...entries(ctx).keys()]) if (!wanted.has(id)) await drop(ctx, id);
  for (const route of wanted.values()) {
    const current = entries(ctx).get(route.id);
    if (current?.proxy && current.key === keyOf(route) && current.route.upstream === route.upstream) continue;
    await open(ctx, route);
  }
}

/** The listener a server-side proxy fault applies its rule to (opened on demand). */
export async function serverProxy(ctx: Ctx, routeId: string): Promise<FaultableProxy> {
  const [row] = await ctx.db.select().from(chaosProxyRoutes).where(eq(chaosProxyRoutes.id, routeId));
  if (!row) throw notFound('Proxy route');
  if (ctx.config.organization) throw new Error(PROXY_NEEDS_LOCATION);
  if (!row.enabled) throw new Error(`Proxy route "${row.name}" is disabled`);
  const entry = await open(ctx, routeSpec(row));
  if (!entry.proxy) throw new Error(`Proxy route "${row.name}" is not listening: ${entry.error}`);
  return entry.proxy;
}

/** Removes a rule from this server's listener for a route; false when the route isn't served here. */
export function serverProxyRule(ctx: Ctx, routeId: string, ruleId: string): boolean {
  const proxy = entries(ctx).get(routeId)?.proxy;
  if (!proxy) return false;
  proxy.remove(ruleId);
  return true;
}

export function serverProxyStatus(ctx: Ctx, routeId: string): ProxyStatus | null {
  const entry = entries(ctx).get(routeId);
  if (!entry) return null;
  return { listening: Boolean(entry.proxy), port: entry.proxy?.port() ?? null, error: entry.error, activeFaults: entry.proxy?.active().length ?? 0 };
}

export async function closeServerProxies(ctx: Ctx): Promise<void> {
  const map = entries(ctx);
  const all = [...map.values()];
  map.clear();
  await Promise.all(all.map((e) => e.proxy?.close().catch(() => undefined)));
}
