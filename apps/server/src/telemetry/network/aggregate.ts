// Flow aggregation: records from the collectors (and the JSON intake) are enriched and summed per
// minute and conversation in memory, then written as network_flows / network_flow_interfaces rows,
// exporter upserts and 10-second `network.flow.*` metrics by a flush loop on every instance.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { networkExporters, networkFlowInterfaces, networkFlows } from '../../db/schema';
import { errorMessage } from '../../lib/util';
import { protocolName, WELL_KNOWN_PORTS, type ExporterInterface, type FlowDirection, type FlowFormat } from '../../shared/network';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { networkEnricher, type EndpointInfo, type NetworkEnricher } from './enrich';
import type { FlowRecord } from './netflow';
import type { SflowCounters } from './sflow';
import { cachedNetworkSettings } from './settings';

const MINUTE = 60_000;
const METRIC_BUCKET = 10_000;
/** Conversations held per minute before new ones are folded into the "other" rows. */
const MAX_LIVE_CONVERSATIONS = 200_000;
const MAX_RETRY_ROWS = 50_000;
const INSERT_CHUNK = 500;

/** The service side of a conversation: the well-known port, else the lower one; 0 without ports. */
export function servicePort(protocol: number, srcPort: number, dstPort: number): number {
  if (protocol !== 6 && protocol !== 17 && protocol !== 132) return 0;
  const srcKnown = WELL_KNOWN_PORTS[srcPort] !== undefined;
  const dstKnown = WELL_KNOWN_PORTS[dstPort] !== undefined;
  if (dstKnown && !srcKnown) return dstPort;
  if (srcKnown && !dstKnown) return srcPort;
  return Math.min(srcPort, dstPort);
}

/** Traffic direction from the kinds of both ends ("external" is anything not ours). */
export function flowDirection(srcKind: string | null, dstKind: string | null): FlowDirection {
  const srcExt = srcKind === 'external';
  const dstExt = dstKind === 'external';
  if (srcExt) return dstExt ? 'external' : 'inbound';
  return dstExt ? 'outbound' : 'internal';
}

const OTHER_KINDS: Record<FlowDirection, [string, string]> = {
  internal: ['internal', 'internal'],
  outbound: ['internal', 'external'],
  inbound: ['external', 'internal'],
  external: ['external', 'external'],
};

export interface FlowBatch {
  exporter: string;
  format: FlowFormat;
  records: FlowRecord[];
  sampling?: number | null;
  receivedAt?: number;
  /** Datagrams the batch was decoded from (0 for the JSON intake). */
  datagrams?: number;
  interfaceNames?: Map<number, string>;
  counters?: SflowCounters[];
}

interface Conversation {
  ts: number;
  exporter: string;
  srcIp: string;
  dstIp: string;
  protocol: number;
  port: number;
  src: EndpointInfo | null;
  dst: EndpointInfo | null;
  bytes: number;
  packets: number;
  flows: number;
  tcpFlags: number;
}

interface InterfaceAcc {
  ts: number;
  exporter: string;
  ifIndex: number;
  direction: 'in' | 'out';
  bytes: number;
  packets: number;
  flows: number;
}

interface ExporterAcc {
  formats: Set<FlowFormat>;
  sampling: number | null;
  datagrams: number;
  flows: number;
  lastSeenAt: number;
  interfaces: Set<number>;
}

interface MetricAcc {
  ts: number;
  tags: Record<string, string>;
  bytes: number;
  packets: number;
}

type FlowRow = typeof networkFlows.$inferInsert;
type InterfaceRow = typeof networkFlowInterfaces.$inferInsert;

export interface FlushResult {
  flows: number;
  interfaces: number;
  exporters: number;
  metrics: number;
}

export class FlowAggregator {
  private readonly minutes = new Map<number, Map<string, Conversation>>();
  private readonly interfaces = new Map<number, Map<string, InterfaceAcc>>();
  private readonly exporters = new Map<string, ExporterAcc>();
  private readonly metrics = new Map<string, MetricAcc>();
  /** Latest interface state per exporter (names from options records, sFlow counters). */
  private readonly exporterInterfaces = new Map<string, Map<number, ExporterInterface>>();
  private readonly counterSamples = new Map<string, { at: number; c: SflowCounters }>();
  private retryFlows: FlowRow[] = [];
  private retryInterfaces: InterfaceRow[] = [];
  private flushing: Promise<unknown> = Promise.resolve();
  /** Records accepted since start (for the collector status). */
  accepted = 0;

  constructor(
    private readonly ctx: Ctx,
    private readonly enricher: NetworkEnricher = networkEnricher(ctx),
  ) {}

  /** Adds decoded records; returns how many were accepted. */
  add(batch: FlowBatch): number {
    const now = batch.receivedAt ?? Date.now();
    const minute = Math.floor(now / MINUTE) * MINUTE;
    const bucket = Math.floor(now / METRIC_BUCKET) * METRIC_BUCKET;
    let convs = this.minutes.get(minute);
    if (!convs) this.minutes.set(minute, (convs = new Map()));
    let ifs = this.interfaces.get(minute);
    if (!ifs) this.interfaces.set(minute, (ifs = new Map()));
    let accepted = 0;
    for (const r of batch.records) {
      if (!(r.bytes >= 0) || !(r.packets >= 0) || !Number.isFinite(r.bytes)) continue;
      accepted++;
      const port = servicePort(r.protocol, r.srcPort, r.dstPort);
      const src = this.enricher.lookup(r.srcIp);
      const dst = this.enricher.lookup(r.dstIp);
      const direction = flowDirection(src.kind, dst.kind);
      let key = `${batch.exporter}|${r.srcIp}|${r.dstIp}|${r.protocol}|${port}`;
      let c = convs.get(key);
      if (!c && convs.size >= MAX_LIVE_CONVERSATIONS) {
        key = `${batch.exporter}|other|${direction}`;
        c = convs.get(key);
        if (!c) {
          const [sk, dk] = OTHER_KINDS[direction];
          c = otherRow(minute, batch.exporter, sk, dk);
          convs.set(key, c);
        }
      } else if (!c) {
        c = { ts: minute, exporter: batch.exporter, srcIp: r.srcIp, dstIp: r.dstIp, protocol: r.protocol, port, src, dst, bytes: 0, packets: 0, flows: 0, tcpFlags: 0 };
        convs.set(key, c);
      }
      c.bytes += r.bytes;
      c.packets += r.packets;
      c.flows += r.flows;
      c.tcpFlags |= r.tcpFlags;
      if (r.inIf) this.addInterface(ifs, minute, batch.exporter, r.inIf, 'in', r);
      if (r.outIf) this.addInterface(ifs, minute, batch.exporter, r.outIf, 'out', r);
      const tags: Record<string, string> = {
        exporter: batch.exporter,
        protocol: protocolName(r.protocol),
        direction,
        port: WELL_KNOWN_PORTS[port] !== undefined ? String(port) : 'other',
        src_service: src.service ?? 'none',
        dst_service: dst.service ?? 'none',
      };
      const mkey = `${bucket}|${tags.exporter}|${tags.protocol}|${direction}|${tags.port}|${tags.src_service}|${tags.dst_service}`;
      const m = this.metrics.get(mkey);
      if (m) {
        m.bytes += r.bytes;
        m.packets += r.packets;
      } else this.metrics.set(mkey, { ts: bucket, tags, bytes: r.bytes, packets: r.packets });
    }
    this.accepted += accepted;
    const e = this.exporterAcc(batch.exporter);
    e.formats.add(batch.format);
    if (batch.sampling) e.sampling = batch.sampling;
    e.datagrams += batch.datagrams ?? 0;
    e.flows += accepted;
    e.lastSeenAt = Math.max(e.lastSeenAt, now);
    if (batch.interfaceNames) for (const [ifIndex, name] of batch.interfaceNames) this.setInterface(batch.exporter, ifIndex, { name });
    if (batch.counters?.length) this.addCounters(batch.exporter, batch.counters, now);
    return accepted;
  }

  private addInterface(ifs: Map<string, InterfaceAcc>, ts: number, exporter: string, ifIndex: number, direction: 'in' | 'out', r: FlowRecord): void {
    const key = `${exporter}|${ifIndex}|${direction}`;
    const acc = ifs.get(key);
    if (acc) {
      acc.bytes += r.bytes;
      acc.packets += r.packets;
      acc.flows += r.flows;
    } else ifs.set(key, { ts, exporter, ifIndex, direction, bytes: r.bytes, packets: r.packets, flows: r.flows });
  }

  private exporterAcc(ip: string): ExporterAcc {
    let e = this.exporters.get(ip);
    if (!e) {
      e = { formats: new Set(), sampling: null, datagrams: 0, flows: 0, lastSeenAt: 0, interfaces: new Set() };
      this.exporters.set(ip, e);
    }
    return e;
  }

  private setInterface(exporter: string, ifIndex: number, patch: Partial<ExporterInterface>): void {
    let m = this.exporterInterfaces.get(exporter);
    if (!m) this.exporterInterfaces.set(exporter, (m = new Map()));
    m.set(ifIndex, { ...(m.get(ifIndex) ?? { ifIndex }), ...patch, ifIndex });
    this.exporterAcc(exporter).interfaces.add(ifIndex);
  }

  /** sFlow counter samples: interface state, rates since the previous sample, `sflow.interface.*` gauges. */
  private addCounters(exporter: string, counters: SflowCounters[], now: number): void {
    const samples: MetricSampleInput[] = [];
    for (const c of counters) {
      const key = `${exporter}|${c.ifIndex}`;
      const prev = this.counterSamples.get(key);
      this.counterSamples.set(key, { at: now, c });
      if (this.counterSamples.size > 50_000) this.counterSamples.delete(this.counterSamples.keys().next().value!);
      const name = this.exporterInterfaces.get(exporter)?.get(c.ifIndex)?.name ?? null;
      const patch: Partial<ExporterInterface> = {
        speedBps: c.speedBps || null,
        admin: c.admin,
        oper: c.oper,
        updatedAt: new Date(now).toISOString(),
      };
      const dt = prev ? (now - prev.at) / 1000 : 0;
      if (prev && dt >= 1) {
        const rate = (cur: number, old: number, bits: 32 | 64) => {
          let d = cur - old;
          if (d < 0) {
            if (bits === 64) return null;
            d += 2 ** 32;
          }
          return d / dt;
        };
        const inBps = rate(c.inOctets, prev.c.inOctets, 64);
        const outBps = rate(c.outOctets, prev.c.outOctets, 64);
        patch.inBps = inBps === null ? null : inBps * 8;
        patch.outBps = outBps === null ? null : outBps * 8;
        patch.inErrors = rate(c.inErrors, prev.c.inErrors, 32);
        patch.outErrors = rate(c.outErrors, prev.c.outErrors, 32);
        const tags: Record<string, string> = { exporter, if_index: String(c.ifIndex), interface: name ?? `if${c.ifIndex}` };
        const gauge = (metric: string, value: number | null | undefined, unit?: string) => {
          if (value === null || value === undefined || !Number.isFinite(value)) return;
          samples.push({ name: metric, kind: 'gauge', timestamp: now, value, tags, ...(unit ? { unit } : {}) });
        };
        gauge('sflow.interface.in_bps', patch.inBps, 'bit/second');
        gauge('sflow.interface.out_bps', patch.outBps, 'bit/second');
        gauge('sflow.interface.in_pps', rate(c.inPackets, prev.c.inPackets, 32), 'packet/second');
        gauge('sflow.interface.out_pps', rate(c.outPackets, prev.c.outPackets, 32), 'packet/second');
        gauge('sflow.interface.in_errors', patch.inErrors, 'error/second');
        gauge('sflow.interface.out_errors', patch.outErrors, 'error/second');
        gauge('sflow.interface.in_discards', rate(c.inDiscards, prev.c.inDiscards, 32), 'packet/second');
        gauge('sflow.interface.out_discards', rate(c.outDiscards, prev.c.outDiscards, 32), 'packet/second');
        if (c.speedBps > 0) {
          if (patch.inBps != null) gauge('sflow.interface.in_utilization', Math.min(100, (patch.inBps / c.speedBps) * 100), 'percent');
          if (patch.outBps != null) gauge('sflow.interface.out_utilization', Math.min(100, (patch.outBps / c.speedBps) * 100), 'percent');
        }
      }
      this.setInterface(exporter, c.ifIndex, patch);
    }
    if (samples.length) {
      void ingestMetrics(this.ctx, samples).catch((err: unknown) => this.ctx.log.warn(`network: storing sFlow counters failed: ${errorMessage(err)}`));
    }
  }

  /** Conversations, interface rows and metric points held in memory. */
  get pending(): { conversations: number; metrics: number } {
    let conversations = 0;
    for (const m of this.minutes.values()) conversations += m.size;
    return { conversations, metrics: this.metrics.size };
  }

  /** Writes closed minutes (every minute with `all`), exporter counters and closed metric buckets. */
  flush(opts: { all?: boolean; now?: number } = {}): Promise<FlushResult> {
    const run = this.flushing.then(() => this.flushOnce(opts));
    this.flushing = run.catch(() => undefined);
    return run;
  }

  private async flushOnce(opts: { all?: boolean; now?: number }): Promise<FlushResult> {
    const now = opts.now ?? Date.now();
    const minuteCutoff = opts.all ? Infinity : Math.floor(now / MINUTE) * MINUTE;
    const metricCutoff = opts.all ? Infinity : Math.floor(now / METRIC_BUCKET) * METRIC_BUCKET;
    const top = cachedNetworkSettings(this.ctx).topConversations;

    const flowRows: FlowRow[] = this.retryFlows;
    const ifRows: InterfaceRow[] = this.retryInterfaces;
    this.retryFlows = [];
    this.retryInterfaces = [];
    for (const [minute, convs] of [...this.minutes]) {
      if (minute >= minuteCutoff) continue;
      this.minutes.delete(minute);
      flowRows.push(...topRows(minute, convs, top));
    }
    for (const [minute, ifs] of [...this.interfaces]) {
      if (minute >= minuteCutoff) continue;
      this.interfaces.delete(minute);
      for (const i of ifs.values()) ifRows.push({ ts: new Date(i.ts), exporter: i.exporter, ifIndex: i.ifIndex, direction: i.direction, bytes: i.bytes, packets: i.packets, flows: i.flows });
    }
    const samples: MetricSampleInput[] = [];
    for (const [key, m] of [...this.metrics]) {
      if (m.ts >= metricCutoff) continue;
      this.metrics.delete(key);
      samples.push({ name: 'network.flow.bytes', kind: 'count', timestamp: m.ts, value: m.bytes, tags: m.tags, unit: 'byte' });
      samples.push({ name: 'network.flow.packets', kind: 'count', timestamp: m.ts, value: m.packets, tags: m.tags, unit: 'packet' });
    }
    const exporters = [...this.exporters];
    this.exporters.clear();

    let flows = 0;
    let interfaces = 0;
    try {
      for (let i = 0; i < flowRows.length; i += INSERT_CHUNK) {
        await this.ctx.db.insert(networkFlows).values(flowRows.slice(i, i + INSERT_CHUNK));
        flows += Math.min(INSERT_CHUNK, flowRows.length - i);
      }
    } catch (err) {
      this.retryFlows = flowRows.slice(flows, flows + MAX_RETRY_ROWS);
      this.ctx.log.warn(`network: storing ${flowRows.length - flows} flow rows failed (${errorMessage(err)}); retrying with the next flush`);
    }
    try {
      for (let i = 0; i < ifRows.length; i += INSERT_CHUNK) {
        await this.ctx.db.insert(networkFlowInterfaces).values(ifRows.slice(i, i + INSERT_CHUNK));
        interfaces += Math.min(INSERT_CHUNK, ifRows.length - i);
      }
    } catch (err) {
      this.retryInterfaces = ifRows.slice(interfaces, interfaces + MAX_RETRY_ROWS);
      this.ctx.log.warn(`network: storing interface flow rows failed: ${errorMessage(err)}`);
    }
    for (const [ip, e] of exporters) {
      try {
        await this.upsertExporter(ip, e);
      } catch (err) {
        this.ctx.log.warn(`network: updating exporter ${ip} failed: ${errorMessage(err)}`);
      }
    }
    if (samples.length) {
      try {
        await ingestMetrics(this.ctx, samples, { now });
      } catch (err) {
        this.ctx.log.warn(`network: storing flow metrics failed: ${errorMessage(err)}`);
      }
    }
    return { flows, interfaces, exporters: exporters.length, metrics: samples.length };
  }

  private async upsertExporter(ip: string, e: ExporterAcc): Promise<void> {
    const ifaces: Record<string, ExporterInterface> = {};
    const known = this.exporterInterfaces.get(ip);
    for (const ifIndex of e.interfaces) {
      const i = known?.get(ifIndex);
      if (i) ifaces[String(ifIndex)] = i;
    }
    const formats = [...e.formats];
    const lastSeen = new Date(e.lastSeenAt || Date.now());
    await this.ctx.db
      .insert(networkExporters)
      .values({ ip, formats, samplingRate: e.sampling, datagrams: e.datagrams, flows: e.flows, interfaces: ifaces, firstSeenAt: lastSeen, lastSeenAt: lastSeen })
      .onConflictDoUpdate({
        target: networkExporters.ip,
        set: {
          formats: sql`(select coalesce(jsonb_agg(distinct f order by f), '[]'::jsonb) from jsonb_array_elements_text(${networkExporters.formats} || excluded.formats) as f)`,
          samplingRate: sql`coalesce(excluded.sampling_rate, ${networkExporters.samplingRate})`,
          datagrams: sql`${networkExporters.datagrams} + excluded.datagrams`,
          flows: sql`${networkExporters.flows} + excluded.flows`,
          interfaces: sql`${networkExporters.interfaces} || excluded.interfaces`,
          lastSeenAt: sql`greatest(${networkExporters.lastSeenAt}, excluded.last_seen_at)`,
        },
      });
  }

  /** Forgets everything in memory (tests). */
  reset(): void {
    this.minutes.clear();
    this.interfaces.clear();
    this.exporters.clear();
    this.metrics.clear();
    this.exporterInterfaces.clear();
    this.counterSamples.clear();
    this.retryFlows = [];
    this.retryInterfaces = [];
    this.accepted = 0;
  }
}

function otherRow(ts: number, exporter: string, srcKind: string, dstKind: string): Conversation {
  return {
    ts,
    exporter,
    srcIp: 'other',
    dstIp: 'other',
    protocol: -1,
    port: -1,
    src: { name: null, kind: srcKind as EndpointInfo['kind'], service: null },
    dst: { name: null, kind: dstKind as EndpointInfo['kind'], service: null },
    bytes: 0,
    packets: 0,
    flows: 0,
    tcpFlags: 0,
  };
}

/** The minute's largest conversations; the rest is summed per exporter and direction. */
function topRows(minute: number, convs: Map<string, Conversation>, top: number): FlowRow[] {
  const all = [...convs.values()];
  const keep: Conversation[] = [];
  const others = new Map<string, Conversation>();
  const fold = (c: Conversation) => {
    const direction = flowDirection(c.src?.kind ?? null, c.dst?.kind ?? null);
    const key = `${c.exporter}|${direction}`;
    let o = others.get(key);
    if (!o) {
      const [sk, dk] = OTHER_KINDS[direction];
      others.set(key, (o = otherRow(minute, c.exporter, sk, dk)));
    }
    o.bytes += c.bytes;
    o.packets += c.packets;
    o.flows += c.flows;
    o.tcpFlags |= c.tcpFlags;
  };
  const real = all.filter((c) => c.srcIp !== 'other');
  for (const c of all) if (c.srcIp === 'other') fold(c);
  if (real.length > top) {
    real.sort((a, b) => b.bytes - a.bytes);
    keep.push(...real.slice(0, top));
    for (const c of real.slice(top)) fold(c);
  } else keep.push(...real);
  return [...keep, ...others.values()].map((c) => ({
    ts: new Date(c.ts),
    exporter: c.exporter,
    srcIp: c.srcIp,
    dstIp: c.dstIp,
    protocol: c.protocol,
    port: c.port,
    srcName: c.src?.name ?? null,
    srcKind: c.src?.kind ?? null,
    srcService: c.src?.service ?? null,
    dstName: c.dst?.name ?? null,
    dstKind: c.dst?.kind ?? null,
    dstService: c.dst?.service ?? null,
    bytes: c.bytes,
    packets: c.packets,
    flows: c.flows,
    tcpFlags: c.tcpFlags,
  }));
}

const aggregators = new WeakMap<Ctx, FlowAggregator>();

export function flowAggregator(ctx: Ctx): FlowAggregator {
  let a = aggregators.get(ctx);
  if (!a) {
    a = new FlowAggregator(ctx);
    aggregators.set(ctx, a);
  }
  return a;
}
