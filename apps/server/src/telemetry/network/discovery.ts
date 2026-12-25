// SNMP discovery: asks every address of an IPv4 block for its system group (short timeout, many in
// flight), records the agents that answer as the scan progresses and turns picked ones into devices.
import { and, desc, eq, lt } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { networkDevices, networkDiscoveries } from '../../db/schema';
import { badRequest, conflict, errorMessage, notFound } from '../../lib/util';
import type { DiscoveredAgent, NetworkDevice, NetworkDiscovery } from '../../shared/network';
import { openValue, sealValue } from '../intake/secrets';
import { callLocation, chosenLocation } from '../../runner/calls';
import { createDevice, routedTarget } from './devices';
import { expandIpv4, normalizeIp, parseCidr } from './ip';
import { probeAgent, type AgentProbe } from './read';
import { SnmpClient } from './snmp';

/** Largest scan (a /22). */
export const MAX_DISCOVERY_ADDRESSES = 1024;
const CONCURRENCY = 64;
/** Addresses a private location scans per call (about 4 seconds when nothing answers). */
const REMOTE_BATCH = 128;
const PROBE_TIMEOUT_MS = 1000;
const MAX_RUNNING = 2;
const PROGRESS_EVERY_MS = 500;
/** A scan still "running" after this long was interrupted by a restart. */
const STALE_MS = 15 * 60_000;

const running = new WeakMap<Ctx, Map<string, Promise<void>>>();

function view(row: typeof networkDiscoveries.$inferSelect): NetworkDiscovery {
  return {
    id: row.id,
    cidr: row.cidr,
    port: row.port,
    locationId: row.locationId,
    status: row.status === 'done' || row.status === 'failed' ? row.status : 'running',
    total: row.total,
    scanned: row.scanned,
    found: row.found ?? [],
    error: row.error,
    startedBy: row.startedBy,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

export async function startDiscovery(ctx: Ctx, input: { cidr: string; port?: number; community?: string; locationId?: string | null }, startedBy: string | null): Promise<NetworkDiscovery> {
  let addresses: string[];
  try {
    addresses = expandIpv4(input.cidr, MAX_DISCOVERY_ADDRESSES);
  } catch (err) {
    throw badRequest(errorMessage(err));
  }
  const active = running.get(ctx) ?? new Map<string, Promise<void>>();
  running.set(ctx, active);
  if (active.size >= MAX_RUNNING) throw conflict(`${active.size} discoveries are already running; wait for one to finish`);
  const community = input.community ?? 'public';
  const locationId = await chosenLocation(ctx, input.locationId);
  const [row] = await ctx.db
    .insert(networkDiscoveries)
    .values({
      cidr: parseCidr(input.cidr)!.text,
      port: input.port ?? 161,
      community: community ? sealValue(ctx.secret, community) : '',
      locationId,
      status: 'running',
      total: addresses.length,
      startedBy,
    })
    .returning();
  const job = scan(ctx, row!.id, addresses, { port: row!.port, community, locationId })
    .catch(async (err: unknown) => {
      ctx.log.warn(`network: discovery of ${row!.cidr} failed: ${errorMessage(err)}`);
      await ctx.db
        .update(networkDiscoveries)
        .set({ status: 'failed', error: errorMessage(err), finishedAt: new Date() })
        .where(eq(networkDiscoveries.id, row!.id))
        .catch(() => undefined);
    })
    .finally(() => active.delete(row!.id));
  active.set(row!.id, job);
  return view(row!);
}

async function scan(ctx: Ctx, id: string, addresses: string[], opts: { port: number; community: string; locationId: string | null }): Promise<void> {
  // Agents already monitored (same address and port; simulators run several agents per address).
  const devices = await ctx.db.select({ id: networkDevices.id, host: networkDevices.host, port: networkDevices.port, locationId: networkDevices.locationId }).from(networkDevices);
  const known = new Map<string, string>();
  for (const d of devices) {
    const ip = normalizeIp(d.host);
    // The same private address can be another device in another network.
    if (ip && d.port === opts.port && d.locationId === opts.locationId) known.set(ip, d.id);
  }
  const found: DiscoveredAgent[] = [];
  let scanned = 0;
  let next = 0;
  let lastWrite = Date.now();
  const progress = async (force = false) => {
    if (!force && Date.now() - lastWrite < PROGRESS_EVERY_MS) return;
    lastWrite = Date.now();
    found.sort((a, b) => ipOrder(a.ip) - ipOrder(b.ip));
    await ctx.db.update(networkDiscoveries).set({ scanned, found: [...found] }).where(eq(networkDiscoveries.id, id));
  };
  const targetAt = (ip: string) => routedTarget(ctx, { host: ip, port: opts.port, community: opts.community, version: '2c', timeoutMs: PROBE_TIMEOUT_MS, retries: 0 });
  const record = async (ips: string[], hits: (AgentProbe | null)[]) => {
    for (const [i, ip] of ips.entries()) {
      const hit = hits[i];
      scanned++;
      if (hit) {
        found.push({
          ip,
          sysName: hit.sys.sysName,
          sysDescr: hit.sys.sysDescr,
          sysObjectId: hit.sys.sysObjectId,
          vendor: hit.vendor,
          profile: hit.profile,
          latencyMs: hit.latencyMs,
          deviceId: known.get(ip) ?? null,
        });
      }
    }
    await progress();
  };
  if (opts.locationId) {
    for (; next < addresses.length; next += REMOTE_BATCH) {
      const ips = addresses.slice(next, next + REMOTE_BATCH);
      await record(ips, await callLocation(ctx, opts.locationId, 'snmp.scan', { targets: ips.map(targetAt) }, 30_000));
    }
  } else {
    const client = new SnmpClient();
    const worker = async () => {
      while (next < addresses.length) {
        const ip = addresses[next++]!;
        await record([ip], [await probeAgent(client, targetAt(ip))]);
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, addresses.length) }, worker));
    } finally {
      await client.close();
    }
  }
  found.sort((a, b) => ipOrder(a.ip) - ipOrder(b.ip));
  await ctx.db.update(networkDiscoveries).set({ status: 'done', scanned, found, finishedAt: new Date() }).where(eq(networkDiscoveries.id, id));
}

const ipOrder = (ip: string) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);

export async function listDiscoveries(ctx: Ctx, limit = 20): Promise<NetworkDiscovery[]> {
  const rows = await ctx.db.select().from(networkDiscoveries).orderBy(desc(networkDiscoveries.startedAt)).limit(limit);
  return rows.map(view);
}

export async function getDiscovery(ctx: Ctx, id: string): Promise<NetworkDiscovery | null> {
  const [row] = await ctx.db.select().from(networkDiscoveries).where(eq(networkDiscoveries.id, id));
  return row ? view(row) : null;
}

/** Waits for the scans started by this instance (tests, shutdown). */
export async function settleDiscoveries(ctx: Ctx): Promise<void> {
  await Promise.all([...(running.get(ctx)?.values() ?? [])]);
}

/** Marks scans left "running" by a restart as failed. */
export async function failStaleDiscoveries(ctx: Ctx): Promise<number> {
  const mine = running.get(ctx);
  const rows = await ctx.db
    .update(networkDiscoveries)
    .set({ status: 'failed', error: 'Interrupted by a server restart', finishedAt: new Date() })
    .where(and(eq(networkDiscoveries.status, 'running'), lt(networkDiscoveries.startedAt, new Date(Date.now() - STALE_MS))))
    .returning({ id: networkDiscoveries.id });
  return rows.filter((r) => !mine?.has(r.id)).length;
}

/** Adds agents found by a discovery as devices, with the scan's port and community. */
export async function addDiscovered(
  ctx: Ctx,
  discoveryId: string,
  picks: { ip: string; name?: string }[],
  defaults: { intervalSeconds?: number; serviceId?: string | null; tags?: Record<string, string> } = {},
): Promise<NetworkDevice[]> {
  const [disc] = await ctx.db.select().from(networkDiscoveries).where(eq(networkDiscoveries.id, discoveryId));
  if (!disc) throw notFound('Discovery');
  const found = new Map((disc.found ?? []).map((f) => [f.ip, f]));
  const community = disc.community ? openValue(ctx.secret, disc.community) : '';
  const existing = new Set((await ctx.db.select({ name: networkDevices.name }).from(networkDevices)).map((d) => d.name));
  const out: NetworkDevice[] = [];
  for (const pick of picks) {
    const agent = found.get(pick.ip);
    if (!agent) throw badRequest(`${pick.ip} was not found by this discovery`);
    if (agent.deviceId) continue;
    let name = (pick.name?.trim() || agent.sysName || agent.ip).slice(0, 200);
    for (let n = 2; existing.has(name); n++) name = `${(pick.name?.trim() || agent.sysName || agent.ip).slice(0, 190)}-${n}`;
    existing.add(name);
    const device = await createDevice(ctx, {
      name,
      host: agent.ip,
      port: disc.port,
      locationId: disc.locationId,
      version: '2c',
      community,
      profile: 'auto',
      intervalSeconds: defaults.intervalSeconds,
      serviceId: defaults.serviceId ?? null,
      tags: defaults.tags,
    });
    agent.deviceId = device.id;
    out.push(device);
  }
  await ctx.db
    .update(networkDiscoveries)
    .set({ found: [...found.values()] })
    .where(eq(networkDiscoveries.id, discoveryId));
  return out;
}
