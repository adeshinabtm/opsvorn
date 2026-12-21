// BER encoding of SNMP v1/v2c messages (RFC 1157, RFC 3416): just the ASN.1 subset SNMP uses.

export const TAG = {
  integer: 0x02,
  octets: 0x04,
  null: 0x05,
  oid: 0x06,
  sequence: 0x30,
  ipaddress: 0x40,
  counter32: 0x41,
  gauge32: 0x42,
  timeticks: 0x43,
  opaque: 0x44,
  counter64: 0x46,
  noSuchObject: 0x80,
  noSuchInstance: 0x81,
  endOfMibView: 0x82,
} as const;

export const PDU = {
  get: 0xa0,
  getNext: 0xa1,
  response: 0xa2,
  set: 0xa3,
  trapV1: 0xa4,
  getBulk: 0xa5,
  inform: 0xa6,
  trapV2: 0xa7,
  report: 0xa8,
} as const;

export const SNMP_VERSION = { v1: 0, v2c: 1, v3: 3 } as const;

/** error-status values (RFC 3416). */
export const ERROR_STATUS: Record<number, string> = {
  0: 'noError',
  1: 'tooBig',
  2: 'noSuchName',
  3: 'badValue',
  4: 'readOnly',
  5: 'genErr',
  6: 'noAccess',
  16: 'authorizationError',
};

export type SnmpValue =
  | { type: 'integer'; value: number }
  | { type: 'octets'; value: Buffer }
  | { type: 'null' }
  | { type: 'oid'; value: string }
  | { type: 'ipaddress'; value: string }
  | { type: 'counter32' | 'gauge32' | 'timeticks'; value: number }
  | { type: 'counter64'; value: bigint }
  | { type: 'opaque'; value: Buffer }
  | { type: 'noSuchObject' | 'noSuchInstance' | 'endOfMibView' };

export interface Varbind {
  oid: string;
  value: SnmpValue;
}

export interface SnmpRequestPdu {
  type: number;
  requestId: number;
  /** error-status, or non-repeaters for GetBulk. */
  errorStatus: number;
  /** error-index, or max-repetitions for GetBulk. */
  errorIndex: number;
  varbinds: Varbind[];
}

export interface SnmpTrapV1Pdu {
  type: typeof PDU.trapV1;
  enterprise: string;
  agentAddr: string;
  genericTrap: number;
  specificTrap: number;
  timestamp: number;
  varbinds: Varbind[];
}

export type SnmpPdu = SnmpRequestPdu | SnmpTrapV1Pdu;

export interface SnmpMessage {
  /** 0 = v1, 1 = v2c (v3 messages are rejected by decodeMessage). */
  version: number;
  community: string;
  pdu: SnmpPdu;
}

export class BerError extends Error {}

export const isTrapV1 = (pdu: SnmpPdu): pdu is SnmpTrapV1Pdu => pdu.type === PDU.trapV1;

// ---------------------------------------------------------------- encoding

function encodeLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

/** Two's complement, minimal length. */
function integerBytes(n: number | bigint): Buffer {
  let v = BigInt(n);
  const bytes: number[] = [];
  for (;;) {
    bytes.unshift(Number(v & 0xffn));
    v >>= 8n;
    const signBit = (bytes[0]! & 0x80) !== 0;
    if ((v === 0n && !signBit) || (v === -1n && signBit)) break;
  }
  return Buffer.from(bytes);
}

export const encInteger = (n: number): Buffer => tlv(TAG.integer, integerBytes(Math.trunc(n)));

export function encOid(oid: string): Buffer {
  const arcs = parseOid(oid);
  if (arcs.length < 2) throw new BerError(`Invalid OID ${oid}`);
  const out: number[] = [];
  const push = (n: number) => {
    const group: number[] = [n % 128];
    let v = Math.floor(n / 128);
    while (v > 0) {
      group.unshift((v % 128) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...group);
  };
  push(arcs[0]! * 40 + arcs[1]!);
  for (let i = 2; i < arcs.length; i++) push(arcs[i]!);
  return tlv(TAG.oid, Buffer.from(out));
}

function encIp(ip: string): Buffer {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) throw new BerError(`Invalid IpAddress ${ip}`);
  return tlv(TAG.ipaddress, Buffer.from(parts));
}

export function encValue(v: SnmpValue): Buffer {
  switch (v.type) {
    case 'integer':
      return encInteger(v.value);
    case 'octets':
      return tlv(TAG.octets, v.value);
    case 'null':
      return tlv(TAG.null, Buffer.alloc(0));
    case 'oid':
      return encOid(v.value);
    case 'ipaddress':
      return encIp(v.value);
    case 'counter32':
    case 'gauge32':
    case 'timeticks':
      return tlv(TAG[v.type], integerBytes(BigInt(Math.trunc(v.value)) & 0xffffffffn));
    case 'counter64':
      return tlv(TAG.counter64, integerBytes(v.value & 0xffffffffffffffffn));
    case 'opaque':
      return tlv(TAG.opaque, v.value);
    case 'noSuchObject':
    case 'noSuchInstance':
    case 'endOfMibView':
      return tlv(TAG[v.type], Buffer.alloc(0));
  }
}

export const encSequence = (parts: Buffer[], tag: number = TAG.sequence): Buffer => tlv(tag, Buffer.concat(parts));

export const encVarbinds = (varbinds: Varbind[]): Buffer => encSequence(varbinds.map((vb) => encSequence([encOid(vb.oid), encValue(vb.value)])));

export function encodePdu(pdu: SnmpPdu): Buffer {
  if (isTrapV1(pdu)) {
    return encSequence(
      [
        encOid(pdu.enterprise),
        encIp(pdu.agentAddr),
        encInteger(pdu.genericTrap),
        encInteger(pdu.specificTrap),
        encValue({ type: 'timeticks', value: pdu.timestamp }),
        encVarbinds(pdu.varbinds),
      ],
      PDU.trapV1,
    );
  }
  return encSequence([encInteger(pdu.requestId), encInteger(pdu.errorStatus), encInteger(pdu.errorIndex), encVarbinds(pdu.varbinds)], pdu.type);
}

export function encodeMessage(msg: SnmpMessage): Buffer {
  return encSequence([encInteger(msg.version), tlv(TAG.octets, Buffer.from(msg.community, 'utf8')), encodePdu(msg.pdu)]);
}

// ---------------------------------------------------------------- decoding

interface Tlv {
  tag: number;
  start: number;
  end: number;
}

class Reader {
  constructor(
    private readonly buf: Buffer,
    public pos: number,
    private readonly limit: number,
  ) {}

  get done(): boolean {
    return this.pos >= this.limit;
  }

  next(): Tlv {
    if (this.pos + 2 > this.limit) throw new BerError('Truncated BER value');
    const tag = this.buf[this.pos++]!;
    let len = this.buf[this.pos++]!;
    if (len & 0x80) {
      const n = len & 0x7f;
      if (n === 0 || n > 4 || this.pos + n > this.limit) throw new BerError('Unsupported BER length');
      len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + this.buf[this.pos++]!;
    }
    const start = this.pos;
    const end = start + len;
    if (end > this.limit) throw new BerError('BER value exceeds its container');
    this.pos = end;
    return { tag, start, end };
  }

  expect(tag: number): Tlv {
    const t = this.next();
    if (t.tag !== tag) throw new BerError(`Expected tag 0x${tag.toString(16)}, got 0x${t.tag.toString(16)}`);
    return t;
  }

  child(t: Tlv): Reader {
    return new Reader(this.buf, t.start, t.end);
  }
}

function readSigned(buf: Buffer, t: Tlv): number {
  if (t.end === t.start) return 0;
  let v = BigInt(buf[t.start]! & 0x80 ? -1 : 0);
  for (let i = t.start; i < t.end; i++) v = (v << 8n) | BigInt(buf[i]!);
  return Number(v);
}

function readUnsigned(buf: Buffer, t: Tlv): bigint {
  let v = 0n;
  for (let i = t.start; i < t.end; i++) v = (v << 8n) | BigInt(buf[i]!);
  return v;
}

function readOid(buf: Buffer, t: Tlv): string {
  if (t.end === t.start) throw new BerError('Empty OID');
  const arcs: number[] = [];
  let v = 0;
  for (let i = t.start; i < t.end; i++) {
    const b = buf[i]!;
    v = v * 128 + (b & 0x7f);
    if (!(b & 0x80)) {
      if (arcs.length === 0) {
        if (v < 40) arcs.push(0, v);
        else if (v < 80) arcs.push(1, v - 40);
        else arcs.push(2, v - 80);
      } else arcs.push(v);
      v = 0;
    }
  }
  return arcs.join('.');
}

function readValue(buf: Buffer, t: Tlv): SnmpValue {
  switch (t.tag) {
    case TAG.integer:
      return { type: 'integer', value: readSigned(buf, t) };
    case TAG.octets:
      return { type: 'octets', value: Buffer.from(buf.subarray(t.start, t.end)) };
    case TAG.null:
      return { type: 'null' };
    case TAG.oid:
      return { type: 'oid', value: readOid(buf, t) };
    case TAG.ipaddress:
      if (t.end - t.start !== 4) throw new BerError('Invalid IpAddress length');
      return { type: 'ipaddress', value: [...buf.subarray(t.start, t.end)].join('.') };
    case TAG.counter32:
      return { type: 'counter32', value: Number(readUnsigned(buf, t) & 0xffffffffn) };
    case TAG.gauge32:
      return { type: 'gauge32', value: Number(readUnsigned(buf, t) & 0xffffffffn) };
    case TAG.timeticks:
      return { type: 'timeticks', value: Number(readUnsigned(buf, t) & 0xffffffffn) };
    case TAG.counter64:
      return { type: 'counter64', value: readUnsigned(buf, t) & 0xffffffffffffffffn };
    case TAG.opaque:
      return { type: 'opaque', value: Buffer.from(buf.subarray(t.start, t.end)) };
    case TAG.noSuchObject:
      return { type: 'noSuchObject' };
    case TAG.noSuchInstance:
      return { type: 'noSuchInstance' };
    case TAG.endOfMibView:
      return { type: 'endOfMibView' };
    default:
      // Unknown application types are kept as opaque bytes rather than failing the whole message.
      return { type: 'opaque', value: Buffer.from(buf.subarray(t.start, t.end)) };
  }
}

function readVarbinds(buf: Buffer, r: Reader): Varbind[] {
  const list = r.child(r.expect(TAG.sequence));
  const out: Varbind[] = [];
  while (!list.done) {
    const vb = list.child(list.expect(TAG.sequence));
    const oid = readOid(buf, vb.expect(TAG.oid));
    out.push({ oid, value: readValue(buf, vb.next()) });
  }
  return out;
}

/** Decodes an SNMP v1/v2c message. Throws BerError for malformed input or other versions. */
export function decodeMessage(buf: Buffer): SnmpMessage {
  const outer = new Reader(buf, 0, buf.length);
  const msg = outer.child(outer.expect(TAG.sequence));
  const version = readSigned(buf, msg.expect(TAG.integer));
  if (version !== SNMP_VERSION.v1 && version !== SNMP_VERSION.v2c) throw new BerError(`Unsupported SNMP version ${version === 3 ? 'v3' : version}`);
  const c = msg.expect(TAG.octets);
  const community = buf.subarray(c.start, c.end).toString('utf8');
  const p = msg.next();
  const body = msg.child(p);
  if (p.tag === PDU.trapV1) {
    const enterprise = readOid(buf, body.expect(TAG.oid));
    const addr = readValue(buf, body.next());
    const genericTrap = readSigned(buf, body.expect(TAG.integer));
    const specificTrap = readSigned(buf, body.expect(TAG.integer));
    const ticks = readValue(buf, body.next());
    return {
      version,
      community,
      pdu: {
        type: PDU.trapV1,
        enterprise,
        agentAddr: addr.type === 'ipaddress' ? addr.value : '0.0.0.0',
        genericTrap,
        specificTrap,
        timestamp: ticks.type === 'timeticks' || ticks.type === 'integer' ? ticks.value : 0,
        varbinds: readVarbinds(buf, body),
      },
    };
  }
  if (p.tag < PDU.get || p.tag > PDU.report) throw new BerError(`Unknown PDU type 0x${p.tag.toString(16)}`);
  const requestId = readSigned(buf, body.expect(TAG.integer));
  const errorStatus = readSigned(buf, body.expect(TAG.integer));
  const errorIndex = readSigned(buf, body.expect(TAG.integer));
  return { version, community, pdu: { type: p.tag, requestId, errorStatus, errorIndex, varbinds: readVarbinds(buf, body) } };
}

// ---------------------------------------------------------------- OIDs and values

export function parseOid(oid: string): number[] {
  const s = oid.startsWith('.') ? oid.slice(1) : oid;
  if (!/^\d+(\.\d+)*$/.test(s)) throw new BerError(`Invalid OID ${oid}`);
  return s.split('.').map(Number);
}

export function isOid(s: string): boolean {
  return /^\.?\d+(\.\d+)+$/.test(s);
}

/** Numeric OID ordering (lexicographic over arcs). */
export function compareOids(a: string, b: string): number {
  const x = a.split('.');
  const y = b.split('.');
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = Number(x[i]) - Number(y[i]);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** True when `oid` is `root` or below it. */
export const oidUnder = (oid: string, root: string): boolean => oid === root || oid.startsWith(`${root}.`);

export const isException = (v: SnmpValue): boolean => v.type === 'noSuchObject' || v.type === 'noSuchInstance' || v.type === 'endOfMibView';

/** Numeric value of a numeric SNMP type (null for others). */
export function numberOf(v: SnmpValue | undefined): number | null {
  if (!v) return null;
  switch (v.type) {
    case 'integer':
    case 'counter32':
    case 'gauge32':
    case 'timeticks':
      return v.value;
    case 'counter64':
      return Number(v.value);
    case 'octets': {
      // Some agents return numbers as strings (e.g. "12.5").
      const n = Number(v.value.toString('utf8').trim());
      return v.value.length && Number.isFinite(n) ? n : null;
    }
    default:
      return null;
  }
}

const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/;

/** Display text of a value: UTF-8 strings as text (trailing NULs dropped), binary strings as hex. */
export function textOf(v: SnmpValue | undefined): string | null {
  if (!v) return null;
  switch (v.type) {
    case 'octets':
    case 'opaque': {
      let end = v.value.length;
      while (end > 0 && v.value[end - 1] === 0) end--;
      const s = v.value.subarray(0, end).toString('utf8');
      return CONTROL.test(s) ? v.value.toString('hex') : s;
    }
    case 'oid':
    case 'ipaddress':
      return v.value;
    case 'counter64':
      return v.value.toString();
    case 'integer':
    case 'counter32':
    case 'gauge32':
    case 'timeticks':
      return String(v.value);
    case 'null':
      return '';
    default:
      return null;
  }
}

/** "00:1a:2b:3c:4d:5e" for a 6-byte physical address. */
export function macOf(v: SnmpValue | undefined): string | null {
  if (!v || v.type !== 'octets' || v.value.length !== 6) return null;
  return [...v.value].map((b) => b.toString(16).padStart(2, '0')).join(':');
}

/** JSON-friendly value for storage and the API. */
export function plainValue(v: SnmpValue): string | number | null {
  switch (v.type) {
    case 'integer':
    case 'counter32':
    case 'gauge32':
    case 'timeticks':
      return v.value;
    case 'counter64':
      return v.value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v.value) : v.value.toString();
    case 'null':
      return null;
    case 'noSuchObject':
    case 'noSuchInstance':
    case 'endOfMibView':
      return null;
    default:
      return textOf(v);
  }
}

/** Builders for agents, tests and traps. */
export const V = {
  int: (value: number): SnmpValue => ({ type: 'integer', value }),
  str: (value: string): SnmpValue => ({ type: 'octets', value: Buffer.from(value, 'utf8') }),
  bytes: (value: Buffer): SnmpValue => ({ type: 'octets', value }),
  oid: (value: string): SnmpValue => ({ type: 'oid', value }),
  ip: (value: string): SnmpValue => ({ type: 'ipaddress', value }),
  counter32: (value: number): SnmpValue => ({ type: 'counter32', value: value % 4294967296 }),
  gauge32: (value: number): SnmpValue => ({ type: 'gauge32', value: Math.min(4294967295, Math.max(0, Math.round(value))) }),
  ticks: (value: number): SnmpValue => ({ type: 'timeticks', value: Math.round(value) % 4294967296 }),
  counter64: (value: number | bigint): SnmpValue => ({ type: 'counter64', value: BigInt(typeof value === 'number' ? Math.floor(value) : value) }),
  null: (): SnmpValue => ({ type: 'null' }),
};
