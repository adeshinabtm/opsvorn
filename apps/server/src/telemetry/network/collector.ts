// UDP collectors for NetFlow v5/v9, IPFIX, sFlow v5 and SNMP traps. Enabled collectors that share a
// host and port share one socket: every datagram is recognized by its header, so a single port
// (4026 in development) can receive all of them. Runs on every instance.
import dgram from 'node:dgram';
import net from 'node:net';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { COLLECTOR_KINDS, COLLECTOR_LABELS, type CollectorKind, type CollectorStatus, type NetworkSettings } from '../../shared/network';
import { flowAggregator, type FlowAggregator } from './aggregate';
import { normalizeIp } from './ip';
import { decodeIpfix, decodeNetflowV5, decodeNetflowV9, TemplateCache, type FlowDecodeResult } from './netflow';
import { effectiveCollectors, networkEnv, type EffectiveCollector, type NetworkEnv } from './settings';
import { decodeSflow, type SflowCounters } from './sflow';
import { trapReceiver } from './traps';

const RECV_BUFFER = 4 * 1024 * 1024;
const FLOW_KINDS: CollectorKind[] = ['netflow', 'ipfix', 'sflow'];

export type DatagramFormat = 'netflow5' | 'netflow9' | 'ipfix' | 'sflow' | 'snmp';

/** Recognizes a datagram by its first bytes. */
export function sniffDatagram(buf: Buffer): DatagramFormat | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0x30) return 'snmp';
  if (buf.readUInt32BE(0) === 5) return 'sflow';
  switch (buf.readUInt16BE(0)) {
    case 5:
      return 'netflow5';
    case 9:
      return 'netflow9';
    case 10:
      return 'ipfix';
  }
  return null;
}

const kindOf = (f: DatagramFormat): CollectorKind => (f === 'snmp' ? 'traps' : f === 'netflow5' || f === 'netflow9' ? 'netflow' : f);

interface Listener {
  key: string;
  host: string;
  port: number;
  kinds: Set<CollectorKind>;
  socket: dgram.Socket | null;
  error: string | null;
  starting: Promise<void> | null;
}

interface KindStats {
  datagrams: number;
  dropped: number;
  lastDatagramAt: number | null;
}

export class NetworkCollector {
  private listeners = new Map<string, Listener>();
  private config: EffectiveCollector[] = [];
  private readonly stats = Object.fromEntries(COLLECTOR_KINDS.map((k) => [k, { datagrams: 0, dropped: 0, lastDatagramAt: null }])) as Record<CollectorKind, KindStats>;
  readonly templates = new TemplateCache();
  private applying: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly ctx: Ctx,
    private readonly aggregator: FlowAggregator = flowAggregator(ctx),
  ) {}

  /** Opens, re-binds and closes sockets to match the settings (and environment overrides). */
  apply(settings: NetworkSettings, env: NetworkEnv = networkEnv()): Promise<void> {
    const run = this.applying.then(() => this.applyOnce(settings, env));
    this.applying = run.catch(() => undefined);
    return run;
  }

  private async applyOnce(settings: NetworkSettings, env: NetworkEnv): Promise<void> {
    if (this.stopped) return;
    // Only the gateway reaches a hosted workspace, so its devices send to an Opsvorn Agent instead.
    this.config = this.ctx.config.organization ? [] : effectiveCollectors(settings, env);
    const wanted = new Map<string, { host: string; port: number; kinds: Set<CollectorKind> }>();
    for (const c of this.config) {
      if (!c.enabled) continue;
      // Port 0 asks the OS for a free port, which cannot be shared between collectors.
      const key = c.port === 0 ? `${c.host}|0|${c.kind}` : `${c.host}|${c.port}`;
      const w = wanted.get(key);
      if (w) w.kinds.add(c.kind);
      else wanted.set(key, { host: c.host, port: c.port, kinds: new Set([c.kind]) });
    }
    for (const [key, l] of this.listeners) {
      if (wanted.has(key)) continue;
      this.listeners.delete(key);
      await closeSocket(l);
    }
    const starts: Promise<void>[] = [];
    for (const [key, w] of wanted) {
      let l = this.listeners.get(key);
      if (!l) {
        l = { key, host: w.host, port: w.port, kinds: w.kinds, socket: null, error: null, starting: null };
        this.listeners.set(key, l);
      }
      l.kinds = w.kinds;
      if (!l.socket) starts.push(this.bind(l));
    }
    await Promise.all(starts);
  }

  private bind(l: Listener): Promise<void> {
    if (l.starting) return l.starting;
    l.starting = (async () => {
      const socket = dgram.createSocket({ type: net.isIPv6(l.host) ? 'udp6' : 'udp4' });
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once('error', reject);
          socket.bind(l.port, l.host, () => {
            socket.off('error', reject);
            resolve();
          });
        });
      } catch (err) {
        try {
          socket.close();
        } catch {
          // never bound
        }
        const message = `cannot listen on udp://${l.host}:${l.port}: ${errorMessage(err)}`;
        if (l.error !== message) this.ctx.log.warn(`network: ${message}`);
        l.error = message;
        return;
      }
      if (!this.listeners.has(l.key) || this.stopped) {
        await new Promise<void>((resolve) => socket.close(() => resolve()));
        return;
      }
      socket.on('error', (err) => this.ctx.log.warn(`network: collector socket error on udp://${l.host}:${l.port}: ${errorMessage(err)}`));
      socket.on('message', (msg, rinfo) => this.receive(l, msg, rinfo));
      try {
        socket.setRecvBufferSize(RECV_BUFFER);
      } catch {
        // The OS limit applies.
      }
      l.socket = socket;
      l.error = null;
      const kinds = [...l.kinds].map((k) => COLLECTOR_LABELS[k]).join(', ');
      this.ctx.log.info(`Network collector listening on udp://${l.host}:${socket.address().port} (${kinds})`);
    })().finally(() => {
      l.starting = null;
    });
    return l.starting;
  }

  /** Handles one datagram (exposed for tests and the replay of captured traffic). */
  receive(l: Pick<Listener, 'kinds' | 'socket'>, msg: Buffer, rinfo: { address: string; port: number }, now = Date.now()): void {
    const format = sniffDatagram(msg);
    const kind = format ? kindOf(format) : null;
    const accepts = kind === 'traps' ? l.kinds.has('traps') : FLOW_KINDS.some((k) => l.kinds.has(k));
    const stats = this.stats[kind && accepts ? kind : ([...l.kinds][0] ?? 'netflow')];
    stats.datagrams++;
    stats.lastDatagramAt = now;
    if (!format || !accepts) {
      stats.dropped++;
      return;
    }
    if (format === 'snmp') {
      const socket = l.socket;
      const ok = trapReceiver(this.ctx).handle(msg, rinfo.address, socket ? (reply) => socket.send(reply, rinfo.port, rinfo.address) : undefined, now);
      if (!ok) stats.dropped++;
      return;
    }
    let exporter = normalizeIp(rinfo.address) ?? rinfo.address;
    let result: FlowDecodeResult;
    let counters: SflowCounters[] | undefined;
    try {
      switch (format) {
        case 'netflow5':
          result = decodeNetflowV5(msg);
          break;
        case 'netflow9':
          result = decodeNetflowV9(msg, exporter, this.templates, now);
          break;
        case 'ipfix':
          result = decodeIpfix(msg, exporter, this.templates, now);
          break;
        case 'sflow': {
          const r = decodeSflow(msg);
          const agent = normalizeIp(r.agent);
          if (agent && agent !== '0.0.0.0' && agent !== '::') exporter = agent;
          result = r;
          counters = r.counters;
          break;
        }
      }
    } catch {
      stats.dropped++;
      return;
    }
    stats.dropped += result.dropped;
    this.aggregator.add({
      exporter,
      format: result.format,
      records: result.records,
      sampling: result.sampling,
      receivedAt: now,
      datagrams: 1,
      interfaceNames: result.interfaceNames,
      counters,
    });
  }

  /** Bound UDP port of a collector (null when it is not listening). */
  port(kind: CollectorKind): number | null {
    for (const l of this.listeners.values()) if (l.kinds.has(kind) && l.socket) return l.socket.address().port;
    return null;
  }

  status(): CollectorStatus[] {
    return COLLECTOR_KINDS.map((kind) => {
      const c = this.config.find((x) => x.kind === kind);
      const l = [...this.listeners.values()].find((x) => x.kinds.has(kind));
      const s = this.stats[kind];
      return {
        kind,
        label: COLLECTOR_LABELS[kind],
        enabled: c?.enabled ?? false,
        port: c?.port ?? 0,
        source: c?.source ?? 'settings',
        boundPort: l?.socket ? l.socket.address().port : null,
        listening: !!l?.socket,
        error: l?.error ?? null,
        datagrams: s.datagrams,
        dropped: s.dropped,
        lastDatagramAt: s.lastDatagramAt === null ? null : new Date(s.lastDatagramAt).toISOString(),
      };
    });
  }

  /** Closes every socket (idempotent). Pending flows and traps are flushed by the caller. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.applying;
    const all = [...this.listeners.values()];
    this.listeners.clear();
    await Promise.all(all.map(closeSocket));
  }

  /** Allows apply() again after stop() (tests restart collectors on the same context). */
  reset(): void {
    this.stopped = false;
  }
}

async function closeSocket(l: Listener): Promise<void> {
  if (l.starting) await l.starting;
  const socket = l.socket;
  l.socket = null;
  if (!socket) return;
  await new Promise<void>((resolve) => {
    try {
      socket.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

const collectors = new WeakMap<Ctx, NetworkCollector>();

export function networkCollector(ctx: Ctx): NetworkCollector {
  let c = collectors.get(ctx);
  if (!c) {
    c = new NetworkCollector(ctx);
    collectors.set(ctx, c);
  }
  return c;
}
