// Datagram protocols: raw UDP, NTP (SNTPv4), SNMP v1/v2c GET and RADIUS Access-Request.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { CheckOutcome } from '../../shared/types';
import { children, decodeInteger, decodeOid, decodeUnsigned, integer, nul, octets, oid, readTlv, sequence, tlv } from './ber';
import { cleanHost, compareValue, fail, num, printable, runProtocol, str, UdpConn, type Probe, type ProtoCtx } from './util';

type Cfg = Record<string, unknown>;

/** Sends, and resends once halfway through the timeout if nothing came back (UDP may drop). */
export async function exchange(p: Probe, conn: UdpConn, packet: Buffer, accept: (m: Buffer) => boolean): Promise<Buffer> {
  conn.send(packet);
  let resent = false;
  for (;;) {
    const m = resent ? await conn.recv() : await conn.recvWithin(Math.max(100, p.remaining() / 2));
    if (!m) {
      resent = true;
      p.note('· no reply yet, retransmitting');
      conn.send(packet);
      continue;
    }
    if (accept(m)) return m;
  }
}

export function noReply(err: unknown, what: string): never {
  const e = err as NodeJS.ErrnoException;
  if (e?.code === 'ECONNREFUSED') fail(`Port unreachable (ICMP) — nothing is listening for ${what}`);
  throw err;
}

// ---- raw UDP

export function udpCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('udp', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const port = num(c.port) ?? fail('Port is required');
    const hex = c.payloadFormat === 'hex';
    const raw = str(c.payload);
    const clean = raw.replace(/[\s:]/g, '');
    if (hex && !/^([0-9a-f]{2})*$/i.test(clean)) fail('Payload is not valid hex');
    const payload = hex ? Buffer.from(clean, 'hex') : Buffer.from(raw, 'utf8');
    const conn = await UdpConn.open(p, host, port);
    conn.send(payload);
    p.sent(`${payload.length} byte(s) ${hex ? clean.slice(0, 120) : printable(raw)}`);
    if (c.expectReply === false) {
      let reply: Buffer | null;
      try {
        reply = await conn.recvWithin(Math.min(2000, Math.max(100, p.remaining() - 50)));
      } catch (err) {
        noReply(err, 'this port');
      }
      if (reply) p.received(`${reply.length} byte(s) ${printable(reply)}`);
      p.fact('Reply', reply ? `${reply.length} byte(s)` : 'none (no ICMP error either)');
      p.result.bytes = reply?.length ?? 0;
      return reply ? `Reply of ${reply.length} byte(s)` : 'Datagram sent; no ICMP port unreachable';
    }
    let reply: Buffer;
    try {
      reply = await conn.recv();
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Timeout')) fail(`No reply within ${p.timeoutMs}ms`);
      noReply(err, 'this port');
    }
    p.received(`${reply.length} byte(s) ${printable(reply)}`);
    const text = reply.toString('utf8');
    p.result.reply = text.slice(0, 2000);
    p.result.replyHex = reply.toString('hex').slice(0, 4000);
    p.result.bytes = reply.length;
    p.fact('Reply', `${reply.length} byte(s)`);
    const expect = str(c.expect);
    if (expect) {
      const ok = hex ? reply.toString('hex').includes(expect.replace(/[\s:]/g, '').toLowerCase()) : text.includes(expect);
      if (!ok) fail(`Reply does not contain "${expect}"`);
    }
    return `Reply of ${reply.length} byte(s) in ${p.elapsed()}ms`;
  });
}

// ---- NTP

const NTP_UNIX_OFFSET = 2_208_988_800;
const now = () => performance.timeOrigin + performance.now();

export function ntpTimestamp(ms: number): Buffer {
  const b = Buffer.alloc(8);
  const secs = Math.floor(ms / 1000);
  b.writeUInt32BE((secs + NTP_UNIX_OFFSET) >>> 0, 0);
  b.writeUInt32BE(Math.min(0xffffffff, Math.round(((ms - secs * 1000) / 1000) * 2 ** 32)) >>> 0, 4);
  return b;
}

export function ntpToMs(b: Buffer, off: number): number {
  return (b.readUInt32BE(off) - NTP_UNIX_OFFSET) * 1000 + (b.readUInt32BE(off + 4) / 2 ** 32) * 1000;
}

export function ntpCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('ntp', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const conn = await UdpConn.open(p, host, num(c.port) ?? 123);
    const req = Buffer.alloc(48);
    req[0] = (0 << 6) | (4 << 3) | 3;
    const t1 = now();
    const origin = ntpTimestamp(t1);
    origin.copy(req, 40);
    p.sent('SNTPv4 client request');
    let res: Buffer;
    let t4 = 0;
    try {
      res = await exchange(p, conn, req, (m) => m.length >= 48 && (m[0]! & 7) === 4 && (m.subarray(24, 32).equals(origin) || (m[1] === 0 && m.length >= 48)));
      t4 = now();
    } catch (err) {
      noReply(err, 'NTP');
    }
    const leap = res[0]! >> 6;
    const version = (res[0]! >> 3) & 7;
    const stratum = res[1]!;
    const refRaw = res.subarray(12, 16);
    const refId = stratum <= 1 ? refRaw.toString('latin1').replace(/\0+$/, '') : `${refRaw[0]}.${refRaw[1]}.${refRaw[2]}.${refRaw[3]}`;
    p.received(`mode 4 stratum ${stratum} ref ${refId}`);
    p.fact('Stratum', stratum, 'stratum');
    p.fact('Reference', refId, 'refId');
    p.result.leap = leap;
    p.result.version = version;
    if (stratum === 0) fail(`Kiss-of-death from server: ${refId || 'unknown code'}`);
    if (leap === 3) fail('Server clock is not synchronised (leap indicator 3)');
    const t2 = ntpToMs(res, 32);
    const t3 = ntpToMs(res, 40);
    const offset = (t2 - t1 + (t3 - t4)) / 2;
    const delay = t4 - t1 - (t3 - t2);
    p.fact('Offset', `${offset >= 0 ? '+' : ''}${offset.toFixed(2)} ms`);
    p.fact('Round trip', `${delay.toFixed(2)} ms`);
    p.result.offsetMs = Math.round(offset * 100) / 100;
    p.result.delayMs = Math.round(delay * 100) / 100;
    const maxOffset = num(c.maxOffsetMs) ?? 500;
    const maxStratum = num(c.maxStratum) ?? 15;
    if (stratum > maxStratum) fail(`Stratum ${stratum} exceeds ${maxStratum}`);
    if (Math.abs(offset) > maxOffset) fail(`Clock offset ${offset.toFixed(1)}ms exceeds ±${maxOffset}ms`);
    return `Offset ${offset >= 0 ? '+' : ''}${offset.toFixed(1)}ms, stratum ${stratum}`;
  });
}

// ---- SNMP

const SNMP_ERRORS = [
  'noError',
  'tooBig',
  'noSuchName',
  'badValue',
  'readOnly',
  'genErr',
  'noAccess',
  'wrongType',
  'wrongLength',
  'wrongEncoding',
  'wrongValue',
  'noCreation',
  'inconsistentValue',
  'resourceUnavailable',
  'commitFailed',
  'undoFailed',
  'authorizationError',
  'notWritable',
  'inconsistentName',
];

export function snmpGetRequest(version: number, community: string, requestId: number, oidText: string): Buffer {
  const pdu = tlv(0xa0, [integer(requestId), integer(0), integer(0), sequence(sequence(oid(oidText), nul()))]);
  return sequence(integer(version), octets(community), pdu);
}

function printableOctets(b: Buffer): string {
  const s = b.toString('utf8');
  return /^[\x20-\x7e\t\r\n]*$/.test(s) ? s : b.length === 6 ? [...b].map((x) => x.toString(16).padStart(2, '0')).join(':') : `0x${b.toString('hex')}`;
}

function ticks(t: number): string {
  let s = Math.floor(t / 100);
  const d = Math.floor(s / 86_400);
  s -= d * 86_400;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${d ? `${d}d ` : ''}${h}h ${m}m`;
}

export function decodeSnmpValue(tag: number, v: Buffer): { type: string; value: string | number | null } {
  const big = (x: bigint) => (x <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(x) : x.toString());
  switch (tag) {
    case 0x02:
      return { type: 'INTEGER', value: decodeInteger(v) };
    case 0x04:
      return { type: 'OCTET STRING', value: printableOctets(v) };
    case 0x05:
      return { type: 'NULL', value: null };
    case 0x06:
      return { type: 'OID', value: decodeOid(v) };
    case 0x40:
      return { type: 'IpAddress', value: [...v].join('.') };
    case 0x41:
      return { type: 'Counter32', value: big(decodeUnsigned(v)) };
    case 0x42:
      return { type: 'Gauge32', value: big(decodeUnsigned(v)) };
    case 0x43:
      return { type: 'TimeTicks', value: big(decodeUnsigned(v)) };
    case 0x44:
      return { type: 'Opaque', value: `0x${v.toString('hex')}` };
    case 0x46:
      return { type: 'Counter64', value: big(decodeUnsigned(v)) };
    case 0x47:
      return { type: 'UInteger32', value: big(decodeUnsigned(v)) };
    case 0x80:
      return { type: 'noSuchObject', value: null };
    case 0x81:
      return { type: 'noSuchInstance', value: null };
    case 0x82:
      return { type: 'endOfMibView', value: null };
    default:
      return { type: `tag 0x${tag.toString(16)}`, value: `0x${v.toString('hex')}` };
  }
}

export function parseSnmpResponse(m: Buffer): { requestId: number; errorStatus: number; errorIndex: number; oid: string; tag: number; raw: Buffer } {
  const msg = children(readTlv(m).value);
  const pdu = msg[2];
  if (!pdu || pdu.tag !== 0xa2) fail('Not an SNMP response');
  const [rid, es, ei, vbl] = children(pdu.value);
  const vb = vbl ? children(vbl.value)[0] : undefined;
  const [name, value] = vb ? children(vb.value) : [];
  return {
    requestId: decodeInteger(rid!.value),
    errorStatus: decodeInteger(es!.value),
    errorIndex: decodeInteger(ei!.value),
    oid: name ? decodeOid(name.value) : '',
    tag: value?.tag ?? 0x05,
    raw: value?.value ?? Buffer.alloc(0),
  };
}

export function snmpCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('snmp', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const oidText = str(c.oid, '1.3.6.1.2.1.1.3.0').replace(/^\./, '');
    const version = c.version === '1' ? 0 : 1;
    const requestId = randomInt(1, 0x7fffffff);
    const conn = await UdpConn.open(p, host, num(c.port) ?? 161);
    p.sent(`GetRequest v${version === 0 ? '1' : '2c'} ${oidText}`);
    let m: Buffer;
    try {
      m = await exchange(p, conn, snmpGetRequest(version, str(c.community, 'public'), requestId, oidText), (r) => {
        try {
          return parseSnmpResponse(r).requestId === requestId;
        } catch {
          return false;
        }
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Timeout')) fail(`No SNMP reply within ${p.timeoutMs}ms (wrong community string or host not reachable?)`);
      noReply(err, 'SNMP');
    }
    const r = parseSnmpResponse(m);
    if (r.errorStatus) {
      p.received(`Response error-status ${r.errorStatus}`);
      fail(`SNMP error ${SNMP_ERRORS[r.errorStatus] ?? r.errorStatus}${r.errorIndex ? ` (varbind ${r.errorIndex})` : ''}`);
    }
    const { type, value } = decodeSnmpValue(r.tag, r.raw);
    p.received(`Response ${r.oid} = ${type}: ${value ?? ''}`);
    p.fact('OID', r.oid, 'oid');
    p.fact('Type', type, 'type');
    p.fact('Value', type === 'TimeTicks' && typeof value === 'number' ? `${value} (${ticks(value)})` : value, undefined);
    p.result.value = value;
    if (r.tag >= 0x80 && r.tag <= 0x82) fail(`${type} for ${r.oid}`);
    const problem = compareValue(value, str(c.condition, 'exists'), c.expected);
    if (problem) fail(problem);
    return `${r.oid} = ${String(value ?? '')}`.slice(0, 200);
  });
}

// ---- RADIUS

const RADIUS_CODES: Record<number, string> = { 1: 'Access-Request', 2: 'Access-Accept', 3: 'Access-Reject', 11: 'Access-Challenge' };
const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();

function attr(type: number, value: Buffer): Buffer {
  if (value.length > 253) fail(`RADIUS attribute ${type} is too long`);
  return Buffer.concat([Buffer.from([type, value.length + 2]), value]);
}

export function hidePassword(password: string, secret: Buffer, authenticator: Buffer): Buffer {
  const pw = Buffer.from(password, 'utf8');
  const padded = Buffer.alloc(Math.max(16, Math.ceil(pw.length / 16) * 16));
  pw.copy(padded);
  const out = Buffer.alloc(padded.length);
  let prev = authenticator;
  for (let i = 0; i < padded.length; i += 16) {
    const b = md5(secret, prev);
    for (let j = 0; j < 16; j++) out[i + j] = padded[i + j]! ^ b[j]!;
    prev = out.subarray(i, i + 16);
  }
  return out;
}

export function radiusAccessRequest(o: { id: number; authenticator: Buffer; secret: Buffer; username: string; password: string; nasIdentifier?: string; called?: string; calling?: string }): Buffer {
  const attrs = [
    attr(80, Buffer.alloc(16)),
    attr(1, Buffer.from(o.username, 'utf8')),
    attr(2, hidePassword(o.password, o.secret, o.authenticator)),
    attr(32, Buffer.from(o.nasIdentifier || 'opsvorn', 'utf8')),
    attr(6, Buffer.from([0, 0, 0, 8])),
  ];
  if (o.called) attrs.push(attr(30, Buffer.from(o.called, 'utf8')));
  if (o.calling) attrs.push(attr(31, Buffer.from(o.calling, 'utf8')));
  const body = Buffer.concat(attrs);
  const packet = Buffer.concat([Buffer.from([1, o.id, 0, 0]), o.authenticator, body]);
  packet.writeUInt16BE(packet.length, 2);
  const mac = createHmac('md5', o.secret).update(packet).digest();
  mac.copy(packet, 20 + 2);
  return packet;
}

function radiusAttrs(packet: Buffer): Array<{ type: number; value: Buffer; offset: number }> {
  const out: Array<{ type: number; value: Buffer; offset: number }> = [];
  for (let off = 20; off + 2 <= packet.length; ) {
    const len = packet[off + 1]!;
    if (len < 2) break;
    out.push({ type: packet[off]!, value: packet.subarray(off + 2, off + len), offset: off });
    off += len;
  }
  return out;
}

export function radiusCheck(c: Cfg, ctx: ProtoCtx): Promise<CheckOutcome> {
  return runProtocol('radius', c, ctx, async (p) => {
    const host = cleanHost(c.host);
    const secret = Buffer.from(str(c.secret), 'utf8');
    if (!secret.length) fail('Shared secret is required');
    const id = randomInt(0, 256);
    const authenticator = randomBytes(16);
    const packet = radiusAccessRequest({
      id,
      authenticator,
      secret,
      username: str(c.username),
      password: str(c.password),
      nasIdentifier: str(c.nasIdentifier),
      called: str(c.calledStationId),
      calling: str(c.callingStationId),
    });
    const conn = await UdpConn.open(p, host, num(c.port) ?? 1812);
    p.sent(`Access-Request id ${id} User-Name "${str(c.username)}" User-Password ••••`);
    let res: Buffer;
    try {
      res = await exchange(p, conn, packet, (m) => m.length >= 20 && m[1] === id);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Timeout')) fail(`No RADIUS reply within ${p.timeoutMs}ms (unknown client or wrong secret?)`);
      noReply(err, 'RADIUS');
    }
    const code = res[0]!;
    const length = res.readUInt16BE(2);
    const reply = res.subarray(0, Math.min(length, res.length));
    const expected = md5(reply.subarray(0, 4), authenticator, reply.subarray(20), secret);
    if (!timingSafeEqual(expected, reply.subarray(4, 20))) fail('Reply authenticator mismatch: the shared secret is wrong');
    const attrs = radiusAttrs(reply);
    const ma = attrs.find((a) => a.type === 80);
    if (ma) {
      const copy = Buffer.from(reply);
      authenticator.copy(copy, 4);
      copy.fill(0, ma.offset + 2, ma.offset + 18);
      const mac = createHmac('md5', secret).update(copy).digest();
      if (!timingSafeEqual(mac, ma.value)) fail('Message-Authenticator mismatch in the reply');
    }
    const name = RADIUS_CODES[code] ?? `code ${code}`;
    const replyMessage = attrs
      .filter((a) => a.type === 18)
      .map((a) => a.value.toString('utf8'))
      .join(' ');
    p.received(`${name}${replyMessage ? ` "${printable(replyMessage)}"` : ''}`);
    p.fact('Reply', name, 'code');
    p.fact('Reply-Message', replyMessage, 'replyMessage');
    if (code === 3) fail(`Access-Reject${replyMessage ? `: ${replyMessage}` : ''}`);
    if (code === 11) fail('Access-Challenge (multi-factor flows are not supported)');
    if (code !== 2) fail(`Unexpected RADIUS ${name}`);
    return `Access-Accept in ${p.elapsed()}ms`;
  });
}
