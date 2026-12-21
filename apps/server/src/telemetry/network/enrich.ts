// Names, kinds and services for the addresses seen in flows: endpoint labels (exact addresses, then
// the longest matching block), SNMP devices and hosts from the infrastructure inventory. Lookups are
// synchronous (flows are enriched as they are aggregated); the index is rebuilt in the background.
import dns from 'node:dns';
import { gt } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { hosts, networkDevices, networkEndpoints } from '../../db/schema';
import { errorMessage } from '../../lib/util';
import { isPrivateIp, type EndpointKind } from '../../shared/network';
import { cachedNetworkSettings } from './settings';
import { cidrContains, normalizeIp, parseCidr, parseIp, type Cidr } from './ip';

export interface EndpointInfo {
  name: string | null;
  kind: EndpointKind;
  service: string | null;
  /** Device id when the address is a polled SNMP device. */
  deviceId?: string;
}

interface Index {
  exact: Map<string, EndpointInfo>;
  /** Longest prefix first. */
  blocks: { cidr: Cidr; info: EndpointInfo }[];
}

const MEMO_MAX = 100_000;
const RDNS_MAX = 20_000;
const RDNS_TTL_MS = 3_600_000;
const RDNS_CONCURRENCY = 4;
const RDNS_QUEUE_MAX = 2_000;
const HOST_LOOKBACK_MS = 7 * 86_400_000;

export class NetworkEnricher {
  private index: Index = { exact: new Map(), blocks: [] };
  private memo = new Map<string, EndpointInfo>();
  private rebuilding: Promise<void> | null = null;
  /** Set when the tables changed while a rebuild was already reading them. */
  private dirty = false;
  private loadedAt = 0;
  private readonly rdns = new Map<string, { name: string | null; at: number }>();
  private readonly rdnsQueue: string[] = [];
  private readonly rdnsQueued = new Set<string>();
  private rdnsActive = 0;
  private readonly resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 });

  constructor(private readonly ctx: Ctx) {}

  get ready(): boolean {
    return this.loadedAt > 0;
  }

  /** Rebuilds the index from endpoints, devices and hosts (concurrent calls share one rebuild). */
  refresh(): Promise<void> {
    if (this.rebuilding) return this.dirty ? this.rebuilding.then(() => this.refresh()) : this.rebuilding;
    this.dirty = false;
    this.rebuilding = this.rebuild()
      .catch((err: unknown) => this.ctx.log.warn(`network: rebuilding the address index failed: ${errorMessage(err)}`))
      .finally(() => {
        this.rebuilding = null;
      });
    return this.rebuilding;
  }

  /** Rebuilds unless the index is fresher than `maxAgeMs`. */
  async ensure(maxAgeMs = 60_000): Promise<void> {
    if (Date.now() - this.loadedAt > maxAgeMs) await this.refresh();
  }

  private async rebuild(): Promise<void> {
    const [endpoints, devices, hostRows] = await Promise.all([
      this.ctx.db.select().from(networkEndpoints),
      this.ctx.db
        .select({ id: networkDevices.id, name: networkDevices.name, host: networkDevices.host, sysName: networkDevices.sysName, tags: networkDevices.tags })
        .from(networkDevices),
      this.ctx.db
        .select({ name: hosts.name, tags: hosts.tags, meta: hosts.meta })
        .from(hosts)
        .where(gt(hosts.lastSeenAt, new Date(Date.now() - HOST_LOOKBACK_MS)))
        .limit(20_000),
    ]);
    const exact = new Map<string, EndpointInfo>();
    const blocks: Index['blocks'] = [];
    // Lowest priority first: later sets overwrite earlier ones.
    for (const h of hostRows) {
      for (const raw of h.meta.ips ?? []) {
        const ip = normalizeIp(raw.split('/')[0] ?? raw);
        if (!ip || ip === '127.0.0.1' || ip === '::1') continue;
        exact.set(ip, { name: h.name, kind: 'host', service: h.tags.service ?? null });
      }
    }
    for (const d of devices) {
      const ip = normalizeIp(d.host);
      if (ip) exact.set(ip, { name: d.name, kind: 'device', service: d.tags.service ?? null, deviceId: d.id });
    }
    for (const e of endpoints) {
      const cidr = parseCidr(e.cidr);
      if (!cidr) continue;
      const info: EndpointInfo = { name: e.name, kind: e.kind as EndpointKind, service: e.service };
      if (cidr.prefix === (cidr.family === 4 ? 32 : 128)) {
        // A label on a device address renames it without losing the device.
        const deviceId = exact.get(cidr.text)?.deviceId;
        exact.set(cidr.text, deviceId ? { ...info, deviceId } : info);
      } else blocks.push({ cidr, info });
    }
    blocks.sort((a, b) => b.cidr.prefix - a.cidr.prefix);
    this.index = { exact, blocks };
    this.memo = new Map();
    this.loadedAt = Date.now();
  }

  /** Marks the index stale (after endpoints or devices change) and rebuilds it in the background. */
  invalidate(): void {
    this.loadedAt = 0;
    if (this.rebuilding) this.dirty = true;
    void this.refresh();
  }

  lookup(rawIp: string): EndpointInfo {
    const hit = this.memo.get(rawIp);
    if (hit) return this.withRdns(rawIp, hit);
    const info = this.resolve(rawIp);
    if (this.memo.size >= MEMO_MAX) this.memo.clear();
    this.memo.set(rawIp, info);
    return this.withRdns(rawIp, info);
  }

  private resolve(rawIp: string): EndpointInfo {
    const ip = normalizeIp(rawIp) ?? rawIp;
    const exact = this.index.exact.get(ip);
    if (exact) return exact;
    const parsed = parseIp(ip);
    if (parsed) {
      for (const b of this.index.blocks) if (cidrContains(b.cidr, parsed)) return b.info;
    }
    return { name: null, kind: isPrivateIp(ip) ? 'internal' : 'external', service: null };
  }

  /** External addresses get their PTR name once it has been looked up (when reverse DNS is on). */
  private withRdns(ip: string, info: EndpointInfo): EndpointInfo {
    if (info.kind !== 'external' || info.name || !cachedNetworkSettings(this.ctx).reverseDns) return info;
    const cached = this.rdns.get(ip);
    if (cached && Date.now() - cached.at < RDNS_TTL_MS) return cached.name ? { ...info, name: cached.name } : info;
    this.queueRdns(ip);
    return cached?.name ? { ...info, name: cached.name } : info;
  }

  /** The PTR name of an address when it has been resolved. */
  hostname(ip: string): string | null {
    return this.rdns.get(ip)?.name ?? null;
  }

  private queueRdns(ip: string): void {
    if (this.rdnsQueued.has(ip) || this.rdnsQueue.length >= RDNS_QUEUE_MAX) return;
    this.rdnsQueued.add(ip);
    this.rdnsQueue.push(ip);
    this.pumpRdns();
  }

  private pumpRdns(): void {
    while (this.rdnsActive < RDNS_CONCURRENCY && this.rdnsQueue.length) {
      const ip = this.rdnsQueue.shift()!;
      this.rdnsActive++;
      void this.resolver
        .reverse(ip)
        .then(
          (names) => names[0] ?? null,
          () => null,
        )
        .then((name) => {
          if (this.rdns.size >= RDNS_MAX) this.rdns.delete(this.rdns.keys().next().value!);
          this.rdns.set(ip, { name, at: Date.now() });
          // Cached flows pick the name up on their next lookup.
          this.memo.delete(ip);
        })
        .finally(() => {
          this.rdnsActive--;
          this.rdnsQueued.delete(ip);
          this.pumpRdns();
        });
    }
  }

  stop(): void {
    this.rdnsQueue.length = 0;
    this.resolver.cancel();
  }
}

const enrichers = new WeakMap<Ctx, NetworkEnricher>();

export function networkEnricher(ctx: Ctx): NetworkEnricher {
  let e = enrichers.get(ctx);
  if (!e) {
    e = new NetworkEnricher(ctx);
    enrichers.set(ctx, e);
  }
  return e;
}
