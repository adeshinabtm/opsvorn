// sFlow v5 decoder (flow samples with raw packet headers or sampled IPv4/IPv6 records, and generic
// interface counter samples) plus an encoder used by tests, the demo and the dev script.
import net from 'node:net';
import type { FlowDecodeResult, FlowRecord } from './netflow';
import { FlowDecodeError } from './netflow';
import { ipv4FromBytes, ipv6FromBytes } from './ip';

export interface SflowCounters {
  ifIndex: number;
  ifType: number;
  speedBps: number;
  admin: 'up' | 'down';
  oper: 'up' | 'down';
  inOctets: number;
  outOctets: number;
  inPackets: number;
  outPackets: number;
  inErrors: number;
  outErrors: number;
  inDiscards: number;
  outDiscards: number;
}

export interface SflowDecodeResult extends FlowDecodeResult {
  /** Agent address from the datagram (identifies the switch even behind NAT). */
  agent: string;
  uptimeMs: number;
  counters: SflowCounters[];
}

class Cursor {
  constructor(
    readonly buf: Buffer,
    public pos: number,
    readonly end: number,
  ) {}
  need(n: number) {
    if (this.pos + n > this.end) throw new FlowDecodeError('sFlow datagram truncated');
  }
  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  u64(): number {
    this.need(8);
    const v = Number(this.buf.readBigUInt64BE(this.pos));
    this.pos += 8;
    return v;
  }
  address(): string {
    const type = this.u32();
    if (type === 1) {
      this.need(4);
      const ip = ipv4FromBytes(this.buf, this.pos);
      this.pos += 4;
      return ip;
    }
    if (type === 2) {
      this.need(16);
      const ip = ipv6FromBytes(this.buf, this.pos);
      this.pos += 16;
      return ip;
    }
    return '0.0.0.0';
  }
  sub(len: number): Cursor {
    this.need(len);
    const c = new Cursor(this.buf, this.pos, this.pos + len);
    this.pos += len;
    return c;
  }
}

interface PacketInfo {
  srcIp: string;
  dstIp: string;
  protocol: number;
  srcPort: number;
  dstPort: number;
  tcpFlags: number;
}

function parseL4(buf: Buffer, o: number, end: number, protocol: number, info: PacketInfo): void {
  if (protocol !== 6 && protocol !== 17 && protocol !== 132) return;
  if (o + 4 > end) return;
  info.srcPort = buf.readUInt16BE(o);
  info.dstPort = buf.readUInt16BE(o + 2);
  if (protocol === 6 && o + 14 <= end) info.tcpFlags = buf[o + 13]!;
}

function parseIpv4(buf: Buffer, o: number, end: number): PacketInfo | null {
  if (o + 20 > end || buf[o]! >> 4 !== 4) return null;
  const ihl = (buf[o]! & 0x0f) * 4;
  const protocol = buf[o + 9]!;
  const info: PacketInfo = { srcIp: ipv4FromBytes(buf, o + 12), dstIp: ipv4FromBytes(buf, o + 16), protocol, srcPort: 0, dstPort: 0, tcpFlags: 0 };
  const fragOffset = buf.readUInt16BE(o + 6) & 0x1fff;
  if (fragOffset === 0) parseL4(buf, o + ihl, end, protocol, info);
  return info;
}

function parseIpv6(buf: Buffer, o: number, end: number): PacketInfo | null {
  if (o + 40 > end || buf[o]! >> 4 !== 6) return null;
  let next = buf[o + 6]!;
  const info: PacketInfo = { srcIp: ipv6FromBytes(buf, o + 8), dstIp: ipv6FromBytes(buf, o + 24), protocol: next, srcPort: 0, dstPort: 0, tcpFlags: 0 };
  let p = o + 40;
  for (let i = 0; i < 8; i++) {
    if (next === 0 || next === 43 || next === 60) {
      if (p + 2 > end) return info;
      const len = (buf[p + 1]! + 1) * 8;
      next = buf[p]!;
      p += len;
    } else if (next === 44) {
      if (p + 8 > end) return info;
      const fragOffset = buf.readUInt16BE(p + 2) >> 3;
      next = buf[p]!;
      p += 8;
      if (fragOffset !== 0) {
        info.protocol = next;
        return info;
      }
    } else if (next === 51) {
      if (p + 2 > end) return info;
      const len = (buf[p + 1]! + 2) * 4;
      next = buf[p]!;
      p += len;
    } else break;
  }
  info.protocol = next;
  parseL4(buf, p, end, next, info);
  return info;
}

/** Decodes the IP 5-tuple of a sampled Ethernet frame (VLAN, QinQ and MPLS aware). */
export function parseEthernet(buf: Buffer, o: number, end: number): PacketInfo | null {
  if (o + 14 > end) return null;
  let type = buf.readUInt16BE(o + 12);
  let p = o + 14;
  while ((type === 0x8100 || type === 0x88a8 || type === 0x9100) && p + 4 <= end) {
    type = buf.readUInt16BE(p + 2);
    p += 4;
  }
  if (type === 0x8847 || type === 0x8848) {
    while (p + 4 <= end) {
      const bottom = buf[p + 2]! & 0x01;
      p += 4;
      if (bottom) break;
    }
    if (p >= end) return null;
    const version = buf[p]! >> 4;
    return version === 4 ? parseIpv4(buf, p, end) : version === 6 ? parseIpv6(buf, p, end) : null;
  }
  if (type === 0x0800) return parseIpv4(buf, p, end);
  if (type === 0x86dd) return parseIpv6(buf, p, end);
  return null;
}

function flowRecords(c: Cursor, samplingRate: number, inIf: number | null, outIf: number | null, out: FlowRecord[]): void {
  const count = c.u32();
  for (let i = 0; i < count; i++) {
    const format = c.u32();
    const len = c.u32();
    const r = c.sub(len);
    c.pos += (4 - (len % 4)) % 4;
    const enterprise = format >>> 12;
    const kind = format & 0xfff;
    if (enterprise !== 0) continue;
    let info: PacketInfo | null = null;
    let length = 0;
    if (kind === 1) {
      const headerProtocol = r.u32();
      length = r.u32();
      const stripped = r.u32();
      const headerLen = r.u32();
      r.need(headerLen);
      const start = r.pos;
      const end = start + headerLen;
      if (headerProtocol === 1) info = parseEthernet(r.buf, start, end);
      else if (headerProtocol === 11) info = parseIpv4(r.buf, start, end);
      else if (headerProtocol === 12) info = parseIpv6(r.buf, start, end);
      // Frame length includes the stripped trailer (FCS); report what crossed the wire.
      length = Math.max(0, length - (headerProtocol === 1 ? stripped : 0));
    } else if (kind === 3) {
      length = r.u32();
      const protocol = r.u32();
      r.need(8);
      const srcIp = ipv4FromBytes(r.buf, r.pos);
      const dstIp = ipv4FromBytes(r.buf, r.pos + 4);
      r.pos += 8;
      info = { srcIp, dstIp, protocol, srcPort: r.u32(), dstPort: r.u32(), tcpFlags: r.u32() & 0xff };
    } else if (kind === 4) {
      length = r.u32();
      const protocol = r.u32();
      r.need(32);
      const srcIp = ipv6FromBytes(r.buf, r.pos);
      const dstIp = ipv6FromBytes(r.buf, r.pos + 16);
      r.pos += 32;
      info = { srcIp, dstIp, protocol, srcPort: r.u32(), dstPort: r.u32(), tcpFlags: r.u32() & 0xff };
    }
    if (!info) continue;
    out.push({ ...info, bytes: length * samplingRate, packets: samplingRate, flows: 1, inIf, outIf });
    // A sample describes one packet: the first decodable record wins.
    return;
  }
}

const ifValue = (v: number) => {
  const format = v >>> 30;
  return format === 0 && (v & 0x3fffffff) !== 0x3fffffff ? v & 0x3fffffff : null;
};

function counterRecords(c: Cursor, out: SflowCounters[]): void {
  const count = c.u32();
  for (let i = 0; i < count; i++) {
    const format = c.u32();
    const len = c.u32();
    const r = c.sub(len);
    c.pos += (4 - (len % 4)) % 4;
    if (format !== 1 || len < 88) continue;
    const ifIndex = r.u32();
    const ifType = r.u32();
    const speedBps = r.u64();
    r.u32(); // direction
    const status = r.u32();
    const inOctets = r.u64();
    const inUcast = r.u32();
    const inMcast = r.u32();
    const inBcast = r.u32();
    const inDiscards = r.u32();
    const inErrors = r.u32();
    r.u32(); // unknown protocols
    const outOctets = r.u64();
    const outUcast = r.u32();
    const outMcast = r.u32();
    const outBcast = r.u32();
    const outDiscards = r.u32();
    const outErrors = r.u32();
    out.push({
      ifIndex,
      ifType,
      speedBps,
      admin: status & 1 ? 'up' : 'down',
      oper: status & 2 ? 'up' : 'down',
      inOctets,
      outOctets,
      inPackets: inUcast + inMcast + inBcast,
      outPackets: outUcast + outMcast + outBcast,
      inErrors,
      outErrors,
      inDiscards,
      outDiscards,
    });
  }
}

export function decodeSflow(buf: Buffer): SflowDecodeResult {
  const c = new Cursor(buf, 0, buf.length);
  if (c.u32() !== 5) throw new FlowDecodeError('Only sFlow version 5 is supported');
  const agent = c.address();
  c.u32(); // sub-agent
  c.u32(); // sequence
  const uptimeMs = c.u32();
  const samples = c.u32();
  const records: FlowRecord[] = [];
  const counters: SflowCounters[] = [];
  let sampling: number | null = null;
  let dropped = 0;
  for (let i = 0; i < samples; i++) {
    const format = c.u32();
    const len = c.u32();
    const s = c.sub(len);
    if (format >>> 12 !== 0) continue;
    try {
      switch (format & 0xfff) {
        case 1: {
          s.u32(); // sequence
          s.u32(); // source id
          const rate = Math.max(1, s.u32());
          s.u32(); // pool
          s.u32(); // drops
          const inIf = ifValue(s.u32());
          const outIf = ifValue(s.u32());
          sampling = rate;
          flowRecords(s, rate, inIf, outIf, records);
          break;
        }
        case 3: {
          s.u32(); // sequence
          s.u32(); // source id type
          s.u32(); // source id index
          const rate = Math.max(1, s.u32());
          s.u32(); // pool
          s.u32(); // drops
          const inFormat = s.u32();
          const inValue = s.u32();
          const outFormat = s.u32();
          const outValue = s.u32();
          sampling = rate;
          flowRecords(s, rate, inFormat === 0 ? inValue : null, outFormat === 0 ? outValue : null, records);
          break;
        }
        case 2:
          s.u32(); // sequence
          s.u32(); // source id
          counterRecords(s, counters);
          break;
        case 4:
          s.u32(); // sequence
          s.u32(); // source id type
          s.u32(); // source id index
          counterRecords(s, counters);
          break;
      }
    } catch {
      dropped++;
    }
  }
  return { format: 'sflow', agent, uptimeMs, records, counters, sampling, dropped };
}

// ---------------------------------------------------------------- encoder

export interface SflowPacket {
  srcIp: string;
  dstIp: string;
  srcPort: number;
  dstPort: number;
  protocol: number;
  /** Original frame length in bytes. */
  length: number;
  tcpFlags?: number;
  vlan?: number;
}

export type SflowSample =
  | { kind: 'flow'; samplingRate: number; inIf?: number; outIf?: number; packet: SflowPacket; format?: 'header' | 'ip' }
  | { kind: 'counters'; counters: SflowCounters };

const u32 = (v: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v >>> 0);
  return b;
};
const u64 = (v: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(Math.max(0, Math.round(v))));
  return b;
};
const opaque = (b: Buffer) => Buffer.concat([u32(b.length), b, Buffer.alloc((4 - (b.length % 4)) % 4)]);

function ipBytes(ip: string): Buffer {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  const b = Buffer.alloc(16);
  const [head, tail] = ip.split('::') as [string, string | undefined];
  const hs = head ? head.split(':') : [];
  const ts = tail ? tail.split(':') : [];
  const groups = [...hs, ...Array<string>(8 - hs.length - ts.length).fill('0'), ...ts];
  groups.forEach((g, i) => b.writeUInt16BE(parseInt(g || '0', 16), i * 2));
  return b;
}

function frameHeader(p: SflowPacket): Buffer {
  const v6 = !net.isIPv4(p.srcIp);
  const eth = Buffer.alloc(14);
  Buffer.from([0x02, 0, 0, 0, 0, 0x02]).copy(eth, 0);
  Buffer.from([0x02, 0, 0, 0, 0, 0x01]).copy(eth, 6);
  const parts: Buffer[] = [eth];
  if (p.vlan) {
    eth.writeUInt16BE(0x8100, 12);
    const tag = Buffer.alloc(4);
    tag.writeUInt16BE(p.vlan & 0x0fff, 0);
    tag.writeUInt16BE(v6 ? 0x86dd : 0x0800, 2);
    parts.push(tag);
  } else eth.writeUInt16BE(v6 ? 0x86dd : 0x0800, 12);
  const l4 = Buffer.alloc(p.protocol === 6 ? 20 : 8);
  if (p.protocol === 6 || p.protocol === 17) {
    l4.writeUInt16BE(p.srcPort, 0);
    l4.writeUInt16BE(p.dstPort, 2);
    if (p.protocol === 6) {
      l4[12] = 0x50;
      l4[13] = p.tcpFlags ?? 0x10;
    }
  }
  if (v6) {
    const ip = Buffer.alloc(40);
    ip[0] = 0x60;
    ip.writeUInt16BE(Math.max(0, p.length - 54), 4);
    ip[6] = p.protocol;
    ip[7] = 64;
    ipBytes(p.srcIp).copy(ip, 8);
    ipBytes(p.dstIp).copy(ip, 24);
    parts.push(ip);
  } else {
    const ip = Buffer.alloc(20);
    ip[0] = 0x45;
    ip.writeUInt16BE(Math.min(0xffff, Math.max(20, p.length - 14)), 2);
    ip[8] = 64;
    ip[9] = p.protocol;
    ipBytes(p.srcIp).copy(ip, 12);
    ipBytes(p.dstIp).copy(ip, 16);
    parts.push(ip);
  }
  parts.push(l4);
  return Buffer.concat(parts);
}

function flowSample(s: Extract<SflowSample, { kind: 'flow' }>, seq: number): Buffer {
  let record: Buffer;
  if (s.format === 'ip' && net.isIPv4(s.packet.srcIp)) {
    const p = s.packet;
    record = Buffer.concat([
      u32(3),
      opaque(Buffer.concat([u32(p.length), u32(p.protocol), ipBytes(p.srcIp), ipBytes(p.dstIp), u32(p.srcPort), u32(p.dstPort), u32(p.tcpFlags ?? 0), u32(0)])),
    ]);
  } else {
    const header = frameHeader(s.packet);
    record = Buffer.concat([u32(1), opaque(Buffer.concat([u32(1), u32(s.packet.length + 4), u32(4), opaque(header)]))]);
  }
  const body = Buffer.concat([u32(seq), u32(s.inIf ?? 0), u32(s.samplingRate), u32(seq * s.samplingRate), u32(0), u32(s.inIf ?? 0), u32(s.outIf ?? 0), u32(1), record]);
  return Buffer.concat([u32(1), opaque(body)]);
}

function counterSample(c: SflowCounters, seq: number): Buffer {
  const record = Buffer.concat([
    u32(c.ifIndex),
    u32(c.ifType),
    u64(c.speedBps),
    u32(1),
    u32((c.admin === 'up' ? 1 : 0) | (c.oper === 'up' ? 2 : 0)),
    u64(c.inOctets),
    u32(c.inPackets),
    u32(0),
    u32(0),
    u32(c.inDiscards),
    u32(c.inErrors),
    u32(0),
    u64(c.outOctets),
    u32(c.outPackets),
    u32(0),
    u32(0),
    u32(c.outDiscards),
    u32(c.outErrors),
    u32(0),
  ]);
  const body = Buffer.concat([u32(seq), u32(c.ifIndex), u32(1), u32(1), opaque(record)]);
  return Buffer.concat([u32(2), opaque(body)]);
}

/** An sFlow v5 datagram from `agent` with the given samples. */
export function encodeSflow(agent: string, samples: SflowSample[], opts: { sequence?: number; uptimeMs?: number } = {}): Buffer {
  const seq = opts.sequence ?? 1;
  const v6 = !net.isIPv4(agent);
  const parts = samples.map((s, i) => (s.kind === 'flow' ? flowSample(s, seq + i) : counterSample(s.counters, seq + i)));
  return Buffer.concat([u32(5), u32(v6 ? 2 : 1), ipBytes(agent), u32(0), u32(seq), u32(opts.uptimeMs ?? 3_600_000), u32(samples.length), ...parts]);
}
