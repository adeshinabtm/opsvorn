// NetFlow v5, NetFlow v9 (RFC 3954) and IPFIX (RFC 7011) decoders producing normalized flow records.
import type { FlowFormat } from '../../shared/network';
import { ipv4FromBytes, ipv6FromBytes } from './ip';

/** One unidirectional flow, with sampling already applied to bytes and packets. */
export interface FlowRecord {
  srcIp: string;
  dstIp: string;
  srcPort: number;
  dstPort: number;
  protocol: number;
  bytes: number;
  packets: number;
  flows: number;
  tcpFlags: number;
  inIf: number | null;
  outIf: number | null;
}

export interface FlowDecodeResult {
  format: FlowFormat;
  records: FlowRecord[];
  /** Sampling rate announced by the exporter (null when unknown). */
  sampling: number | null;
  /** Data sets skipped because their template is unknown (or records were malformed). */
  dropped: number;
  /** Interface names announced in options records (ifIndex → name). */
  interfaceNames?: Map<number, string>;
}

export class FlowDecodeError extends Error {}

// ---------------------------------------------------------------- NetFlow v5

const V5_HEADER = 24;
const V5_RECORD = 48;

export function decodeNetflowV5(buf: Buffer): FlowDecodeResult {
  if (buf.length < V5_HEADER) throw new FlowDecodeError('NetFlow v5 datagram shorter than its header');
  const count = buf.readUInt16BE(2);
  if (count > 30 || buf.length < V5_HEADER + count * V5_RECORD) throw new FlowDecodeError(`NetFlow v5 datagram truncated (${count} records announced)`);
  const samplingField = buf.readUInt16BE(22);
  const interval = samplingField & 0x3fff;
  const sampling = interval > 1 ? interval : 1;
  const records: FlowRecord[] = [];
  for (let i = 0; i < count; i++) {
    const o = V5_HEADER + i * V5_RECORD;
    records.push({
      srcIp: ipv4FromBytes(buf, o),
      dstIp: ipv4FromBytes(buf, o + 4),
      inIf: buf.readUInt16BE(o + 12),
      outIf: buf.readUInt16BE(o + 14),
      packets: buf.readUInt32BE(o + 16) * sampling,
      bytes: buf.readUInt32BE(o + 20) * sampling,
      srcPort: buf.readUInt16BE(o + 32),
      dstPort: buf.readUInt16BE(o + 34),
      tcpFlags: buf[o + 37]!,
      protocol: buf[o + 38]!,
      flows: 1,
    });
  }
  return { format: 'netflow5', records, sampling: interval > 1 ? interval : null, dropped: 0 };
}

// ---------------------------------------------------------------- templates

interface FieldSpec {
  id: number;
  length: number;
  /** Private enterprise number (IPFIX), 0 for IANA elements. */
  pen: number;
}

interface Template {
  fields: FieldSpec[];
  /** Options template: the first `scopeCount` fields are scope fields. */
  options: boolean;
  scopeCount: number;
  updatedAt: number;
}

const TEMPLATE_TTL_MS = 2 * 60 * 60_000;
const MAX_TEMPLATES = 20_000;
/** Reverse information elements of IPFIX biflows (RFC 5103). */
const REVERSE_PEN = 29305;

/** Templates and sampling announced by each exporter / observation domain. */
export class TemplateCache {
  private readonly templates = new Map<string, Template>();
  private readonly sampling = new Map<string, number>();
  private readonly samplers = new Map<string, number>();

  get size(): number {
    return this.templates.size;
  }

  set(exporter: string, domain: number, id: number, t: Omit<Template, 'updatedAt'>, now: number): void {
    const key = `${exporter}|${domain}|${id}`;
    this.templates.delete(key);
    this.templates.set(key, { ...t, updatedAt: now });
    if (this.templates.size > MAX_TEMPLATES) this.templates.delete(this.templates.keys().next().value!);
  }

  get(exporter: string, domain: number, id: number, now: number): Template | null {
    const t = this.templates.get(`${exporter}|${domain}|${id}`);
    if (!t) return null;
    if (now - t.updatedAt > TEMPLATE_TTL_MS) {
      this.templates.delete(`${exporter}|${domain}|${id}`);
      return null;
    }
    return t;
  }

  withdraw(exporter: string, domain: number, id: number | null): void {
    if (id !== null) {
      this.templates.delete(`${exporter}|${domain}|${id}`);
      return;
    }
    const prefix = `${exporter}|${domain}|`;
    for (const k of [...this.templates.keys()]) if (k.startsWith(prefix)) this.templates.delete(k);
  }

  setSampling(exporter: string, domain: number, rate: number, samplerId: number | null): void {
    if (!(rate >= 1)) return;
    if (samplerId !== null) this.samplers.set(`${exporter}|${domain}|${samplerId}`, rate);
    else this.sampling.set(`${exporter}|${domain}`, rate);
  }

  samplingFor(exporter: string, domain: number, samplerId: number | null): number | null {
    if (samplerId !== null) {
      const s = this.samplers.get(`${exporter}|${domain}|${samplerId}`);
      if (s) return s;
    }
    return this.sampling.get(`${exporter}|${domain}`) ?? null;
  }

  clear(): void {
    this.templates.clear();
    this.sampling.clear();
    this.samplers.clear();
  }
}

function readUint(buf: Buffer, offset: number, length: number): number {
  switch (length) {
    case 1:
      return buf[offset]!;
    case 2:
      return buf.readUInt16BE(offset);
    case 4:
      return buf.readUInt32BE(offset);
    case 8:
      return Number(buf.readBigUInt64BE(offset));
    default: {
      let v = 0;
      for (let i = 0; i < Math.min(length, 8); i++) v = v * 256 + buf[offset + i]!;
      return v;
    }
  }
}

interface RawRecord {
  bytes: number | null;
  packets: number | null;
  totalBytes: number | null;
  totalPackets: number | null;
  postBytes: number | null;
  postPackets: number | null;
  revBytes: number | null;
  revPackets: number | null;
  initiatorBytes: number | null;
  responderBytes: number | null;
  initiatorPackets: number | null;
  responderPackets: number | null;
  flows: number | null;
  protocol: number;
  tcpFlags: number;
  srcPort: number;
  dstPort: number;
  srcIp: string | null;
  dstIp: string | null;
  inIf: number | null;
  outIf: number | null;
  samplingInterval: number | null;
  samplingSpace: number | null;
  samplerId: number | null;
  ifName: string | null;
}

const emptyRaw = (): RawRecord => ({
  bytes: null,
  packets: null,
  totalBytes: null,
  totalPackets: null,
  postBytes: null,
  postPackets: null,
  revBytes: null,
  revPackets: null,
  initiatorBytes: null,
  responderBytes: null,
  initiatorPackets: null,
  responderPackets: null,
  flows: null,
  protocol: 0,
  tcpFlags: 0,
  srcPort: 0,
  dstPort: 0,
  srcIp: null,
  dstIp: null,
  inIf: null,
  outIf: null,
  samplingInterval: null,
  samplingSpace: null,
  samplerId: null,
  ifName: null,
});

function assign(r: RawRecord, f: FieldSpec, buf: Buffer, o: number, len: number): void {
  if (f.pen === REVERSE_PEN) {
    if (f.id === 1) r.revBytes = readUint(buf, o, len);
    else if (f.id === 2) r.revPackets = readUint(buf, o, len);
    return;
  }
  if (f.pen !== 0) return;
  switch (f.id) {
    case 1:
      r.bytes = readUint(buf, o, len);
      break;
    case 2:
      r.packets = readUint(buf, o, len);
      break;
    case 3:
      r.flows = readUint(buf, o, len);
      break;
    case 4:
      r.protocol = buf[o + len - 1]!;
      break;
    case 6:
      r.tcpFlags = buf[o + len - 1]!;
      break;
    case 7:
      r.srcPort = readUint(buf, o, len);
      break;
    case 8:
      if (len === 4) r.srcIp = ipv4FromBytes(buf, o);
      break;
    case 10:
      r.inIf = readUint(buf, o, len);
      break;
    case 11:
      r.dstPort = readUint(buf, o, len);
      break;
    case 12:
      if (len === 4) r.dstIp = ipv4FromBytes(buf, o);
      break;
    case 14:
      r.outIf = readUint(buf, o, len);
      break;
    case 23:
      r.postBytes = readUint(buf, o, len);
      break;
    case 24:
      r.postPackets = readUint(buf, o, len);
      break;
    case 27:
      if (len === 16) r.srcIp = ipv6FromBytes(buf, o);
      break;
    case 28:
      if (len === 16) r.dstIp = ipv6FromBytes(buf, o);
      break;
    case 34:
    case 50:
    case 305:
      r.samplingInterval = readUint(buf, o, len);
      break;
    case 306:
      r.samplingSpace = readUint(buf, o, len);
      break;
    case 48:
    case 302:
      r.samplerId = readUint(buf, o, len);
      break;
    case 82:
      r.ifName = buf.subarray(o, o + len).toString('utf8').replace(/\0+$/, '');
      break;
    case 85:
      r.totalBytes = readUint(buf, o, len);
      break;
    case 86:
      r.totalPackets = readUint(buf, o, len);
      break;
    case 231:
      r.initiatorBytes = readUint(buf, o, len);
      break;
    case 232:
      r.responderBytes = readUint(buf, o, len);
      break;
    case 298:
      r.initiatorPackets = readUint(buf, o, len);
      break;
    case 299:
      r.responderPackets = readUint(buf, o, len);
      break;
  }
}

/** Sampling rate of a record's own fields (interval, or interval + space for systematic sampling). */
function recordSampling(r: RawRecord): number | null {
  if (r.samplingInterval === null || r.samplingInterval < 1) return null;
  if (r.samplingSpace !== null) return (r.samplingInterval + r.samplingSpace) / r.samplingInterval;
  return r.samplingInterval;
}

/** Converts a decoded data record into one or two (biflow, firewall) flow records. */
function toFlows(r: RawRecord, sampling: number, out: FlowRecord[]): boolean {
  if (!r.srcIp || !r.dstIp) return false;
  const base = { protocol: r.protocol, tcpFlags: r.tcpFlags, flows: r.flows ?? 1 };
  const fwdBytes = r.bytes ?? r.initiatorBytes ?? r.totalBytes ?? r.postBytes;
  const fwdPackets = r.packets ?? r.initiatorPackets ?? r.totalPackets ?? r.postPackets ?? 0;
  if (fwdBytes !== null && fwdBytes > 0) {
    out.push({
      ...base,
      srcIp: r.srcIp,
      dstIp: r.dstIp,
      srcPort: r.srcPort,
      dstPort: r.dstPort,
      bytes: fwdBytes * sampling,
      packets: fwdPackets * sampling,
      inIf: r.inIf,
      outIf: r.outIf,
    });
  }
  const revBytes = r.revBytes ?? r.responderBytes;
  if (revBytes !== null && revBytes > 0) {
    out.push({
      ...base,
      flows: fwdBytes ? 0 : base.flows,
      srcIp: r.dstIp,
      dstIp: r.srcIp,
      srcPort: r.dstPort,
      dstPort: r.srcPort,
      bytes: revBytes * sampling,
      packets: (r.revPackets ?? r.responderPackets ?? 0) * sampling,
      inIf: r.outIf,
      outIf: r.inIf,
    });
  }
  return true;
}

function decodeDataSet(
  buf: Buffer,
  start: number,
  end: number,
  t: Template,
  ipfix: boolean,
  exporter: string,
  domain: number,
  cache: TemplateCache,
  out: FlowRecord[],
  names: Map<number, string>,
): { ok: boolean; sampling: number | null } {
  const fixed = t.fields.reduce((n, f) => n + (f.length === 0xffff ? 1 : f.length), 0);
  if (fixed === 0) return { ok: false, sampling: null };
  let pos = start;
  let announced: number | null = null;
  while (pos + fixed <= end) {
    const r = emptyRaw();
    for (const f of t.fields) {
      let len = f.length;
      if (ipfix && len === 0xffff) {
        if (pos >= end) return { ok: false, sampling: announced };
        len = buf[pos++]!;
        if (len === 255) {
          if (pos + 2 > end) return { ok: false, sampling: announced };
          len = buf.readUInt16BE(pos);
          pos += 2;
        }
      }
      if (pos + len > end) return { ok: false, sampling: announced };
      if (len > 0) assign(r, f, buf, pos, len);
      pos += len;
    }
    if (t.options) {
      const rate = recordSampling(r);
      if (rate !== null) {
        cache.setSampling(exporter, domain, rate, r.samplerId);
        announced = rate;
      }
      if (r.ifName && r.inIf !== null) names.set(r.inIf, r.ifName);
      continue;
    }
    const sampling = recordSampling(r) ?? cache.samplingFor(exporter, domain, r.samplerId) ?? 1;
    toFlows(r, sampling, out);
  }
  return { ok: true, sampling: announced };
}

function readTemplateFields(buf: Buffer, pos: number, end: number, count: number, ipfix: boolean): { fields: FieldSpec[]; pos: number } | null {
  const fields: FieldSpec[] = [];
  for (let i = 0; i < count; i++) {
    if (pos + 4 > end) return null;
    let id = buf.readUInt16BE(pos);
    const length = buf.readUInt16BE(pos + 2);
    pos += 4;
    let pen = 0;
    if (ipfix && id & 0x8000) {
      if (pos + 4 > end) return null;
      id &= 0x7fff;
      pen = buf.readUInt32BE(pos);
      pos += 4;
    }
    fields.push({ id, length, pen });
  }
  return { fields, pos };
}

// ---------------------------------------------------------------- NetFlow v9

export function decodeNetflowV9(buf: Buffer, exporter: string, cache: TemplateCache, now = Date.now()): FlowDecodeResult {
  if (buf.length < 20) throw new FlowDecodeError('NetFlow v9 datagram shorter than its header');
  const domain = buf.readUInt32BE(16);
  const records: FlowRecord[] = [];
  const names = new Map<number, string>();
  let dropped = 0;
  let sampling: number | null = null;
  let pos = 20;
  while (pos + 4 <= buf.length) {
    const setId = buf.readUInt16BE(pos);
    const setLen = buf.readUInt16BE(pos + 2);
    if (setLen < 4 || pos + setLen > buf.length) throw new FlowDecodeError('NetFlow v9 flowset length is invalid');
    const end = pos + setLen;
    let p = pos + 4;
    if (setId === 0) {
      while (p + 4 <= end) {
        const id = buf.readUInt16BE(p);
        const count = buf.readUInt16BE(p + 2);
        const f = readTemplateFields(buf, p + 4, end, count, false);
        if (!f) break;
        cache.set(exporter, domain, id, { fields: f.fields, options: false, scopeCount: 0 }, now);
        p = f.pos;
      }
    } else if (setId === 1) {
      while (p + 6 <= end) {
        const id = buf.readUInt16BE(p);
        const scopeLen = buf.readUInt16BE(p + 2);
        const optLen = buf.readUInt16BE(p + 4);
        const count = (scopeLen + optLen) / 4;
        if (!Number.isInteger(count) || count === 0) break;
        const f = readTemplateFields(buf, p + 6, end, count, false);
        if (!f) break;
        // v9 scope fields use their own type space (1 system, 2 interface…): keep them out of the way.
        const fields = f.fields.map((x, i) => (i < scopeLen / 4 ? { ...x, id: x.id === 2 ? 10 : 0x7fff } : x));
        cache.set(exporter, domain, id, { fields, options: true, scopeCount: scopeLen / 4 }, now);
        p = f.pos;
        // Option templates are padded to 32 bits.
        if (end - p < 6) break;
      }
    } else if (setId >= 256) {
      const t = cache.get(exporter, domain, setId, now);
      if (!t) dropped++;
      else {
        const r = decodeDataSet(buf, p, end, t, false, exporter, domain, cache, records, names);
        if (!r.ok) dropped++;
        if (r.sampling !== null) sampling = r.sampling;
      }
    }
    pos = end;
  }
  return {
    format: 'netflow9',
    records,
    sampling: sampling ?? cache.samplingFor(exporter, domain, null),
    dropped,
    ...(names.size ? { interfaceNames: names } : {}),
  };
}

// ---------------------------------------------------------------- IPFIX

export function decodeIpfix(buf: Buffer, exporter: string, cache: TemplateCache, now = Date.now()): FlowDecodeResult {
  if (buf.length < 16) throw new FlowDecodeError('IPFIX message shorter than its header');
  const length = buf.readUInt16BE(2);
  if (length < 16 || length > buf.length) throw new FlowDecodeError('IPFIX message length is invalid');
  const domain = buf.readUInt32BE(12);
  const records: FlowRecord[] = [];
  const names = new Map<number, string>();
  let dropped = 0;
  let sampling: number | null = null;
  let pos = 16;
  while (pos + 4 <= length) {
    const setId = buf.readUInt16BE(pos);
    const setLen = buf.readUInt16BE(pos + 2);
    if (setLen < 4 || pos + setLen > length) throw new FlowDecodeError('IPFIX set length is invalid');
    const end = pos + setLen;
    let p = pos + 4;
    if (setId === 2 || setId === 3) {
      const options = setId === 3;
      while (p + 4 <= end) {
        const id = buf.readUInt16BE(p);
        const count = buf.readUInt16BE(p + 2);
        if (count === 0) {
          // Template withdrawal (id 2/3 withdraws every template of the domain).
          cache.withdraw(exporter, domain, id === 2 || id === 3 ? null : id);
          p += 4;
          continue;
        }
        if (id < 256) break;
        let scopeCount = 0;
        let fieldsAt = p + 4;
        if (options) {
          if (p + 6 > end) break;
          scopeCount = buf.readUInt16BE(p + 4);
          fieldsAt = p + 6;
        }
        const f = readTemplateFields(buf, fieldsAt, end, count, true);
        if (!f) break;
        cache.set(exporter, domain, id, { fields: f.fields, options, scopeCount }, now);
        p = f.pos;
      }
    } else if (setId >= 256) {
      const t = cache.get(exporter, domain, setId, now);
      if (!t) dropped++;
      else {
        const r = decodeDataSet(buf, p, end, t, true, exporter, domain, cache, records, names);
        if (!r.ok) dropped++;
        if (r.sampling !== null) sampling = r.sampling;
      }
    }
    pos = end;
  }
  return {
    format: 'ipfix',
    records,
    sampling: sampling ?? cache.samplingFor(exporter, domain, null),
    dropped,
    ...(names.size ? { interfaceNames: names } : {}),
  };
}

// ---------------------------------------------------------------- encoders (tests, demo, dev)

export interface EncodeFlow {
  srcIp: string;
  dstIp: string;
  srcPort: number;
  dstPort: number;
  protocol: number;
  bytes: number;
  packets: number;
  tcpFlags?: number;
  inIf?: number;
  outIf?: number;
}

const ip4 = (ip: string) => Buffer.from(ip.split('.').map(Number));

/** A NetFlow v5 datagram (at most 30 flows). */
export function encodeNetflowV5(flows: EncodeFlow[], opts: { sampling?: number; uptimeMs?: number; sequence?: number; now?: number } = {}): Buffer {
  const list = flows.slice(0, 30);
  const buf = Buffer.alloc(V5_HEADER + list.length * V5_RECORD);
  const now = opts.now ?? Date.now();
  buf.writeUInt16BE(5, 0);
  buf.writeUInt16BE(list.length, 2);
  buf.writeUInt32BE((opts.uptimeMs ?? 3_600_000) >>> 0, 4);
  buf.writeUInt32BE(Math.floor(now / 1000) >>> 0, 8);
  buf.writeUInt32BE(opts.sequence ?? 0, 16);
  buf.writeUInt16BE(opts.sampling && opts.sampling > 1 ? 0x4000 | (opts.sampling & 0x3fff) : 0, 22);
  list.forEach((f, i) => {
    const o = V5_HEADER + i * V5_RECORD;
    ip4(f.srcIp).copy(buf, o);
    ip4(f.dstIp).copy(buf, o + 4);
    buf.writeUInt16BE(f.inIf ?? 0, o + 12);
    buf.writeUInt16BE(f.outIf ?? 0, o + 14);
    buf.writeUInt32BE(f.packets >>> 0, o + 16);
    buf.writeUInt32BE(f.bytes >>> 0, o + 20);
    buf.writeUInt16BE(f.srcPort, o + 32);
    buf.writeUInt16BE(f.dstPort, o + 34);
    buf[o + 37] = f.tcpFlags ?? 0;
    buf[o + 38] = f.protocol;
  });
  return buf;
}

/** IANA fields of the template used by the encoders below. */
const ENCODER_FIELDS: [id: number, len: number][] = [
  [8, 4],
  [12, 4],
  [7, 2],
  [11, 2],
  [4, 1],
  [6, 1],
  [1, 8],
  [2, 8],
  [10, 4],
  [14, 4],
];

function recordsWithInterfaces(flows: EncodeFlow[]): Buffer {
  const size = 38;
  const rec = Buffer.alloc(size * flows.length);
  flows.forEach((f, i) => {
    const o = i * size;
    ip4(f.srcIp).copy(rec, o);
    ip4(f.dstIp).copy(rec, o + 4);
    rec.writeUInt16BE(f.srcPort, o + 8);
    rec.writeUInt16BE(f.dstPort, o + 10);
    rec[o + 12] = f.protocol;
    rec[o + 13] = f.tcpFlags ?? 0;
    rec.writeBigUInt64BE(BigInt(Math.round(f.bytes)), o + 14);
    rec.writeBigUInt64BE(BigInt(Math.round(f.packets)), o + 22);
    rec.writeUInt32BE(f.inIf ?? 0, o + 30);
    rec.writeUInt32BE(f.outIf ?? 0, o + 34);
  });
  return rec;
}

function pad4(b: Buffer): Buffer {
  const rem = b.length % 4;
  return rem ? Buffer.concat([b, Buffer.alloc(4 - rem)]) : b;
}

function set(id: number, body: Buffer, pad: boolean): Buffer {
  const content = pad ? pad4(Buffer.concat([Buffer.alloc(4), body])).subarray(4) : body;
  const h = Buffer.alloc(4);
  h.writeUInt16BE(id, 0);
  h.writeUInt16BE(content.length + 4, 2);
  return Buffer.concat([h, content]);
}

function templateBody(templateId: number): Buffer {
  const b = Buffer.alloc(4 + ENCODER_FIELDS.length * 4);
  b.writeUInt16BE(templateId, 0);
  b.writeUInt16BE(ENCODER_FIELDS.length, 2);
  ENCODER_FIELDS.forEach(([id, len], i) => {
    b.writeUInt16BE(id, 4 + i * 4);
    b.writeUInt16BE(len, 6 + i * 4);
  });
  return b;
}

/** Options template + record announcing a sampling interval (field 34). */
function samplingOptions(v9: boolean, templateId: number, rate: number): Buffer[] {
  if (v9) {
    const t = Buffer.alloc(14);
    t.writeUInt16BE(templateId, 0);
    t.writeUInt16BE(4, 2); // scope length: one field
    t.writeUInt16BE(4, 4); // option length: one field
    t.writeUInt16BE(1, 6); // scope: system
    t.writeUInt16BE(4, 8);
    t.writeUInt16BE(34, 10); // SAMPLING_INTERVAL
    t.writeUInt16BE(4, 12);
    const d = Buffer.alloc(8);
    d.writeUInt32BE(0, 0);
    d.writeUInt32BE(rate, 4);
    return [set(1, t, true), set(templateId, d, true)];
  }
  const t = Buffer.alloc(14);
  t.writeUInt16BE(templateId, 0);
  t.writeUInt16BE(2, 2); // field count
  t.writeUInt16BE(1, 4); // scope field count
  t.writeUInt16BE(149, 6); // observationDomainId
  t.writeUInt16BE(4, 8);
  t.writeUInt16BE(34, 10); // samplingInterval
  t.writeUInt16BE(4, 12);
  const d = Buffer.alloc(8);
  d.writeUInt32BE(0, 0);
  d.writeUInt32BE(rate, 4);
  return [set(3, t, false), set(templateId, d, false)];
}

export interface TemplateEncodeOptions {
  /** Observation domain (IPFIX) / source id (v9). */
  domain?: number;
  templateId?: number;
  /** Include the template set (exporters resend it periodically). */
  withTemplate?: boolean;
  sampling?: number;
  sequence?: number;
  now?: number;
}

/** A NetFlow v9 datagram with (optionally) its template. */
export function encodeNetflowV9(flows: EncodeFlow[], opts: TemplateEncodeOptions = {}): Buffer {
  const templateId = opts.templateId ?? 256;
  const sets: Buffer[] = [];
  if (opts.withTemplate !== false) sets.push(set(0, templateBody(templateId), true));
  if (opts.sampling && opts.sampling > 1) sets.push(...samplingOptions(true, templateId + 1, opts.sampling));
  if (flows.length) sets.push(set(templateId, recordsWithInterfaces(flows), true));
  const h = Buffer.alloc(20);
  h.writeUInt16BE(9, 0);
  h.writeUInt16BE(flows.length + (opts.withTemplate !== false ? 1 : 0), 2);
  h.writeUInt32BE(3_600_000, 4);
  h.writeUInt32BE(Math.floor((opts.now ?? Date.now()) / 1000) >>> 0, 8);
  h.writeUInt32BE(opts.sequence ?? 0, 12);
  h.writeUInt32BE(opts.domain ?? 0, 16);
  return Buffer.concat([h, ...sets]);
}

/** An IPFIX message with (optionally) its template. */
export function encodeIpfix(flows: EncodeFlow[], opts: TemplateEncodeOptions = {}): Buffer {
  const templateId = opts.templateId ?? 256;
  const sets: Buffer[] = [];
  if (opts.withTemplate !== false) sets.push(set(2, templateBody(templateId), false));
  if (opts.sampling && opts.sampling > 1) sets.push(...samplingOptions(false, templateId + 1, opts.sampling));
  if (flows.length) sets.push(set(templateId, recordsWithInterfaces(flows), false));
  const body = Buffer.concat(sets);
  const h = Buffer.alloc(16);
  h.writeUInt16BE(10, 0);
  h.writeUInt16BE(16 + body.length, 2);
  h.writeUInt32BE(Math.floor((opts.now ?? Date.now()) / 1000) >>> 0, 4);
  h.writeUInt32BE(opts.sequence ?? 0, 8);
  h.writeUInt32BE(opts.domain ?? 0, 12);
  return Buffer.concat([h, body]);
}

