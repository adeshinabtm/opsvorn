// Traffic between resources seen in network flows (NetFlow, IPFIX, sFlow, VPC flow logs): calls
// edges from client to server with the ports used, for the addresses the map knows (private IPs,
// pod and service IPs, host names). The addresses resolve against the catalog of the previous
// collection, so new resources get their edges one collection later. Edges only: a derived source.
import { isNull, sql } from 'drizzle-orm';
import { cloudResources } from '../../../db/schema';
import type { EdgeInput } from '../../../shared/cloudmap';
import { protocolName } from '../../../shared/network';
import { num, query } from '../../metrics/db';
import { AliasIndex } from '../overlays';
import type { ResourceSource } from '../registry';
import { hostId } from './hosts';

const WINDOW_MS = 3_600_000;
/** Conversations smaller than this in the window are not drawn (health checks, scrapes, noise). */
export const MIN_EDGE_BYTES = 1_000_000;
const MAX_EDGES = 2000;
const MAX_PORTS = 20;
/** Endpoint kinds whose name is a label for many addresses, not a resource. */
const UNNAMED_KINDS = new Set(['external', 'internal', 'network']);

export interface FlowPair {
  srcIp: string;
  dstIp: string;
  protocol: number;
  port: number;
  srcName: string | null;
  srcKind: string | null;
  dstName: string | null;
  dstKind: string | null;
  bytes: number;
}

export type EndpointResolver = (ip: string, name: string | null, kind: string | null) => string | null;

/**
 * Calls edges from conversations (pure: exported for tests). Per protocol and port, the end with
 * more peers is the server; between two ends with as many, the direction carrying more bytes is
 * the responses (from the server), and one direction alone is the requests.
 */
export function flowEdges(rows: FlowPair[], resolve: EndpointResolver, minBytes = MIN_EDGE_BYTES): EdgeInput[] {
  const svc = (r: FlowPair) => `${r.protocol}/${r.port}`;
  const peers = new Map<string, Set<string>>();
  const peer = (key: string, ip: string, other: string) => {
    let set = peers.get(key + '|' + ip);
    if (!set) peers.set(key + '|' + ip, (set = new Set()));
    set.add(other);
  };
  const pairBytes = new Map<string, number>();
  for (const r of rows) {
    const k = svc(r);
    peer(k, r.srcIp, r.dstIp);
    peer(k, r.dstIp, r.srcIp);
    pairBytes.set(`${k}|${r.srcIp}>${r.dstIp}`, (pairBytes.get(`${k}|${r.srcIp}>${r.dstIp}`) ?? 0) + r.bytes);
  }
  const memo = new Map<string, string | null>();
  const resolved = (ip: string, name: string | null, kind: string | null) => {
    const key = `${ip}|${name ?? ''}|${kind ?? ''}`;
    if (!memo.has(key)) memo.set(key, resolve(ip, name, kind));
    return memo.get(key)!;
  };
  const out = new Map<string, { from: string; to: string; bytes: number; ports: Set<string> }>();
  for (const r of rows) {
    const k = svc(r);
    const a = peers.get(`${k}|${r.srcIp}`)!.size;
    const b = peers.get(`${k}|${r.dstIp}`)!.size;
    let srcServes: boolean;
    if (a !== b) srcServes = a > b;
    else {
      const forward = pairBytes.get(`${k}|${r.srcIp}>${r.dstIp}`)!;
      const back = pairBytes.get(`${k}|${r.dstIp}>${r.srcIp}`) ?? 0;
      srcServes = back > 0 && (forward > back || (forward === back && r.srcIp < r.dstIp));
    }
    const client = srcServes ? resolved(r.dstIp, r.dstName, r.dstKind) : resolved(r.srcIp, r.srcName, r.srcKind);
    const server = srcServes ? resolved(r.srcIp, r.srcName, r.srcKind) : resolved(r.dstIp, r.dstName, r.dstKind);
    if (!client || !server || client === server) continue;
    const key = `${client}\u0000${server}`;
    let e = out.get(key);
    if (!e) out.set(key, (e = { from: client, to: server, bytes: 0, ports: new Set() }));
    e.bytes += r.bytes;
    e.ports.add(r.port ? `${protocolName(r.protocol)}/${r.port}` : protocolName(r.protocol));
  }
  return [...out.values()]
    .filter((e) => e.bytes >= minBytes)
    .sort((x, y) => y.bytes - x.bytes || (x.from + x.to < y.from + y.to ? -1 : 1))
    .slice(0, MAX_EDGES)
    .map((e) => ({ from: e.from, to: e.to, kind: 'calls' as const, attrs: { ports: [...e.ports].sort().slice(0, MAX_PORTS) } }));
}

/** Resolves flow endpoints to the resources of the catalog: host names, then addresses, then labels. */
export function catalogResolver(index: AliasIndex): EndpointResolver {
  return (ip, name, kind) =>
    (kind === 'host' && name ? index.get(hostId(name)) : null) ?? index.resolve(ip) ?? (name && !UNNAMED_KINDS.has(kind ?? '') ? index.resolve(name) : null);
}

export const networkSource: ResourceSource = {
  id: 'network',
  label: 'Network flows',
  priority: 70,
  derived: true,
  async collect(ctx, { now }) {
    const rows = await query<{
      src_ip: string;
      dst_ip: string;
      protocol: unknown;
      port: unknown;
      src_name: string | null;
      src_kind: string | null;
      dst_name: string | null;
      dst_kind: string | null;
      bytes: unknown;
    }>(
      ctx,
      sql`select src_ip, dst_ip, protocol, port, max(src_name) as src_name, max(src_kind) as src_kind, max(dst_name) as dst_name, max(dst_kind) as dst_kind, sum(bytes) as bytes
        from network_flows where ts >= ${new Date(now - WINDOW_MS)} and ts < ${new Date(now)} and src_ip <> 'other' and protocol in (6, 17, 132)
        group by 1, 2, 3, 4 order by sum(bytes) desc limit 20000`,
    );
    if (!rows.length) return { resources: [], edges: [] };
    const catalog = await ctx.db
      .select({ id: cloudResources.id, name: cloudResources.name, aliases: cloudResources.aliases, attrs: cloudResources.attrs })
      .from(cloudResources)
      .where(isNull(cloudResources.deletedAt));
    const pairs: FlowPair[] = rows.map((r) => ({
      srcIp: r.src_ip,
      dstIp: r.dst_ip,
      protocol: num(r.protocol),
      port: num(r.port),
      srcName: r.src_name,
      srcKind: r.src_kind,
      dstName: r.dst_name,
      dstKind: r.dst_kind,
      bytes: num(r.bytes),
    }));
    return { resources: [], edges: flowEdges(pairs, catalogResolver(new AliasIndex(catalog))) };
  },
};
