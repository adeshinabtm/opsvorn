// DNS over the wire (RFC 1035) for record types and transports the system resolver cannot do:
// UDP with TCP fallback on truncation, TCP, DNS-over-HTTPS (RFC 8484) and EDNS0 with the DO bit.
import dgram from 'node:dgram';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { trustedDatagrams, trustedSocket } from '../lib/outbound-guard';

export const DNS_TYPE_CODES: Record<string, number> = {
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  NAPTR: 35,
  OPT: 41,
  DS: 43,
  SSHFP: 44,
  RRSIG: 46,
  NSEC: 47,
  DNSKEY: 48,
  NSEC3: 50,
  TLSA: 52,
  SVCB: 64,
  HTTPS: 65,
  ANY: 255,
  CAA: 257,
};
const TYPE_NAMES = Object.fromEntries(Object.entries(DNS_TYPE_CODES).map(([k, v]) => [v, k])) as Record<number, string>;
export const RCODES = ['NOERROR', 'FORMERR', 'SERVFAIL', 'NXDOMAIN', 'NOTIMP', 'REFUSED', 'YXDOMAIN', 'YXRRSET', 'NXRRSET', 'NOTAUTH', 'NOTZONE'];

export interface DnsRecord {
  name: string;
  type: number;
  typeName: string;
  ttl: number;
  data: string;
}

export interface DnsMessage {
  id: number;
  rcode: number;
  rcodeName: string;
  flags: { aa: boolean; tc: boolean; rd: boolean; ra: boolean; ad: boolean; cd: boolean };
  answers: DnsRecord[];
  authority: DnsRecord[];
}

export class DnsError extends Error {}

function encodeName(name: string): Buffer {
  const labels = name.replace(/\.$/, '').split('.').filter(Boolean);
  const parts: Buffer[] = [];
  for (const l of labels) {
    const b = Buffer.from(l, 'utf8');
    if (b.length > 63) throw new DnsError(`Label "${l.slice(0, 20)}…" is longer than 63 bytes`);
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  const out = Buffer.concat(parts);
  if (out.length > 255) throw new DnsError('Name is longer than 255 bytes');
  return out;
}

/** In-addr/ip6 reverse name for PTR lookups given an IP address. */
export function reverseName(ip: string): string {
  if (net.isIPv4(ip)) return `${ip.split('.').reverse().join('.')}.in-addr.arpa`;
  if (!net.isIPv6(ip)) return ip;
  const [head = '', tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return `${groups
    .map((g) => g.padStart(4, '0'))
    .join('')
    .split('')
    .reverse()
    .join('.')}.ip6.arpa`;
}

export function encodeQuery(id: number, name: string, type: string, o: { dnssec?: boolean } = {}): Buffer {
  const code = DNS_TYPE_CODES[type];
  if (!code) throw new DnsError(`Unsupported record type ${type}`);
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(0x0100 | 0x0020, 2);
  head.writeUInt16BE(1, 4);
  head.writeUInt16BE(1, 10);
  const q = Buffer.alloc(4);
  q.writeUInt16BE(code, 0);
  q.writeUInt16BE(1, 2);
  const opt = Buffer.alloc(11);
  opt[0] = 0;
  opt.writeUInt16BE(41, 1);
  opt.writeUInt16BE(1232, 3);
  opt.writeUInt32BE(o.dnssec ? 0x8000 : 0, 5);
  opt.writeUInt16BE(0, 9);
  return Buffer.concat([head, encodeName(name), q, opt]);
}

function readName(buf: Buffer, off: number): [string, number] {
  const labels: string[] = [];
  let next = -1;
  let jumps = 0;
  let i = off;
  for (;;) {
    if (i >= buf.length) throw new DnsError('Truncated name');
    const len = buf[i]!;
    if (len === 0) {
      i++;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (++jumps > 32) throw new DnsError('Name compression loop');
      if (next < 0) next = i + 2;
      i = ((len & 0x3f) << 8) | buf[i + 1]!;
      continue;
    }
    labels.push(buf.toString('utf8', i + 1, i + 1 + len));
    i += 1 + len;
  }
  return [labels.join('.') || '.', next >= 0 ? next : i];
}

function ipv6(b: Buffer): string {
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i));
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen && j - i > 1) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart < 0) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}

function characterStrings(b: Buffer): string[] {
  const out: string[] = [];
  for (let i = 0; i < b.length; ) {
    const n = b[i]!;
    out.push(b.toString('utf8', i + 1, i + 1 + n));
    i += 1 + n;
  }
  return out;
}

const SVC_KEYS = ['mandatory', 'alpn', 'no-default-alpn', 'port', 'ipv4hint', 'ech', 'ipv6hint'];

function svcParams(b: Buffer): string[] {
  const out: string[] = [];
  for (let i = 0; i + 4 <= b.length; ) {
    const key = b.readUInt16BE(i);
    const len = b.readUInt16BE(i + 2);
    const v = b.subarray(i + 4, i + 4 + len);
    i += 4 + len;
    const name = SVC_KEYS[key] ?? `key${key}`;
    if (key === 1) out.push(`alpn=${characterStrings(v).join(',')}`);
    else if (key === 2) out.push(name);
    else if (key === 3) out.push(`port=${v.readUInt16BE(0)}`);
    else if (key === 4) {
      const ips: string[] = [];
      for (let j = 0; j + 4 <= v.length; j += 4) ips.push([...v.subarray(j, j + 4)].join('.'));
      out.push(`ipv4hint=${ips.join(',')}`);
    } else if (key === 6) {
      const ips: string[] = [];
      for (let j = 0; j + 16 <= v.length; j += 16) ips.push(ipv6(v.subarray(j, j + 16)));
      out.push(`ipv6hint=${ips.join(',')}`);
    } else if (key === 5) out.push(`ech=${v.toString('base64')}`);
    else out.push(`${name}=${v.toString('hex')}`);
  }
  return out;
}

const trimDot = (s: string) => (s === '.' ? s : s.replace(/\.$/, ''));

function formatRdata(type: number, buf: Buffer, off: number, len: number): string {
  const rd = buf.subarray(off, off + len);
  const name = (at: number) => trimDot(readName(buf, at)[0]);
  switch (type) {
    case 1:
      return [...rd].join('.');
    case 28:
      return ipv6(rd);
    case 2:
    case 5:
    case 12:
      return name(off);
    case 15:
      return `${rd.readUInt16BE(0)} ${name(off + 2)}`;
    case 16:
      return characterStrings(rd).join('');
    case 33:
      return `${rd.readUInt16BE(0)} ${rd.readUInt16BE(2)} ${rd.readUInt16BE(4)} ${name(off + 6)}`;
    case 6: {
      const [mname, at1] = readName(buf, off);
      const [rname, at2] = readName(buf, at1);
      const v = (k: number) => buf.readUInt32BE(at2 + k * 4);
      return `${trimDot(mname)} ${trimDot(rname)} ${v(0)} ${v(1)} ${v(2)} ${v(3)} ${v(4)}`;
    }
    case 35: {
      const order = rd.readUInt16BE(0);
      const pref = rd.readUInt16BE(2);
      let i = 4;
      const strs: string[] = [];
      for (let k = 0; k < 3; k++) {
        const n = rd[i]!;
        strs.push(rd.toString('utf8', i + 1, i + 1 + n));
        i += 1 + n;
      }
      return `${order} ${pref} "${strs[0]}" "${strs[1]}" "${strs[2]}" ${name(off + i)}`;
    }
    case 43:
      return `${rd.readUInt16BE(0)} ${rd[2]} ${rd[3]} ${rd.subarray(4).toString('hex').toUpperCase()}`;
    case 44:
      return `${rd[0]} ${rd[1]} ${rd.subarray(2).toString('hex').toUpperCase()}`;
    case 46: {
      const [signer] = readName(buf, off + 18);
      return `${TYPE_NAMES[rd.readUInt16BE(0)] ?? rd.readUInt16BE(0)} ${rd[2]} ${rd[3]} ${rd.readUInt32BE(4)} ${rd.readUInt32BE(8)} ${rd.readUInt32BE(12)} ${rd.readUInt16BE(16)} ${trimDot(signer)}`;
    }
    case 48:
      return `${rd.readUInt16BE(0)} ${rd[2]} ${rd[3]} ${rd.subarray(4).toString('base64')}`;
    case 52:
      return `${rd[0]} ${rd[1]} ${rd[2]} ${rd.subarray(3).toString('hex').toUpperCase()}`;
    case 64:
    case 65: {
      const [target, at] = readName(buf, off + 2);
      return [rd.readUInt16BE(0), trimDot(target), ...svcParams(buf.subarray(at, off + len))].join(' ');
    }
    case 257: {
      const tagLen = rd[1]!;
      return `${rd[0]} ${rd.toString('utf8', 2, 2 + tagLen)} "${rd.toString('utf8', 2 + tagLen)}"`;
    }
    default:
      return `\\# ${len} ${rd.toString('hex')}`;
  }
}

export function decodeMessage(buf: Buffer): DnsMessage {
  if (buf.length < 12) throw new DnsError('Truncated DNS response');
  const flags = buf.readUInt16BE(2);
  const counts = [buf.readUInt16BE(4), buf.readUInt16BE(6), buf.readUInt16BE(8), buf.readUInt16BE(10)] as const;
  let i = 12;
  for (let q = 0; q < counts[0]; q++) i = readName(buf, i)[1] + 4;
  const section = (n: number): DnsRecord[] => {
    const out: DnsRecord[] = [];
    for (let k = 0; k < n; k++) {
      const [name, at] = readName(buf, i);
      if (at + 10 > buf.length) throw new DnsError('Truncated resource record');
      const type = buf.readUInt16BE(at);
      const ttl = buf.readUInt32BE(at + 4);
      const len = buf.readUInt16BE(at + 8);
      const off = at + 10;
      if (off + len > buf.length) throw new DnsError('Truncated resource record');
      if (type !== 41) out.push({ name: trimDot(name), type, typeName: TYPE_NAMES[type] ?? `TYPE${type}`, ttl, data: formatRdata(type, buf, off, len) });
      i = off + len;
    }
    return out;
  };
  const answers = section(counts[1]);
  const authority = section(counts[2]);
  const rcode = flags & 0x0f;
  return {
    id: buf.readUInt16BE(0),
    rcode,
    rcodeName: RCODES[rcode] ?? `RCODE${rcode}`,
    flags: { aa: Boolean(flags & 0x0400), tc: Boolean(flags & 0x0200), rd: Boolean(flags & 0x0100), ra: Boolean(flags & 0x0080), ad: Boolean(flags & 0x0020), cd: Boolean(flags & 0x0010) },
    answers,
    authority,
  };
}

function udpQuery(server: string, port: number, query: Buffer, timeoutMs: number, trusted?: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const sock = (trusted ? trustedDatagrams : dgram.createSocket)(net.isIPv6(server) ? 'udp6' : 'udp4');
    const id = query.readUInt16BE(0);
    let settled = false;
    const done = (err: Error | null, msg?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(retry);
      sock.close();
      if (err) reject(err);
      else resolve(msg!);
    };
    sock.on('message', (m) => {
      if (m.length >= 2 && m.readUInt16BE(0) === id) done(null, m);
    });
    sock.on('error', (e) => done(e));
    const send = () => sock.send(query, port, server, (e) => e && done(e));
    send();
    const retry = setTimeout(send, Math.max(200, timeoutMs / 2));
    const timer = setTimeout(() => done(new DnsError(`No reply from ${server}:${port} within ${timeoutMs}ms`)), timeoutMs);
  });
}

function tcpQuery(server: string, port: number, query: Buffer, timeoutMs: number, trusted?: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let settled = false;
    const sock = (trusted ? trustedSocket() : new net.Socket()).connect({ host: server, port });
    const done = (err: Error | null, msg?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(msg!);
    };
    sock.on('connect', () => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(query.length);
      sock.write(Buffer.concat([len, query]));
    });
    sock.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) done(null, buf.subarray(2, 2 + buf.readUInt16BE(0)));
    });
    sock.on('error', (e) => done(e));
    sock.on('close', () => done(new DnsError(`${server}:${port} closed the TCP connection without an answer`)));
    const timer = setTimeout(() => done(new DnsError(`No reply from ${server}:${port} (TCP) within ${timeoutMs}ms`)), timeoutMs);
  });
}

async function dohQuery(url: string, query: Buffer, timeoutMs: number): Promise<Buffer> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/dns-message', accept: 'application/dns-message' },
    body: new Uint8Array(query),
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((err: Error) => {
    throw new DnsError(err.name === 'TimeoutError' ? `No reply from ${url} within ${timeoutMs}ms` : `DoH request failed: ${(err.cause as Error | undefined)?.message ?? err.message}`);
  });
  if (!res.ok) throw new DnsError(`DoH server returned HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('application/dns-message')) throw new DnsError(`DoH server answered with ${type || 'no content type'} (expected application/dns-message)`);
  return Buffer.from(await res.arrayBuffer());
}

export interface WireQuery {
  name: string;
  type: string;
  transport: 'udp' | 'tcp' | 'doh';
  server?: string;
  port?: number;
  dohUrl?: string;
  dnssec?: boolean;
  /** The server is this machine's own resolver, which may be on a private network. */
  trusted?: boolean;
  timeoutMs: number;
}

export interface WireAnswer {
  message: DnsMessage;
  transport: 'udp' | 'tcp' | 'doh';
  server: string;
  rttMs: number;
  truncatedRetry: boolean;
}

export async function wireQuery(q: WireQuery): Promise<WireAnswer> {
  const id = q.transport === 'doh' ? 0 : Math.floor(Math.random() * 0xffff);
  const query = encodeQuery(id, q.name, q.type, { dnssec: q.dnssec });
  const t0 = performance.now();
  const left = () => Math.max(100, Math.round(q.timeoutMs - (performance.now() - t0)));
  if (q.transport === 'doh') {
    if (!q.dohUrl) throw new DnsError('DNS-over-HTTPS needs a resolver URL');
    const message = decodeMessage(await dohQuery(q.dohUrl, query, q.timeoutMs));
    return { message, transport: 'doh', server: q.dohUrl, rttMs: Math.round(performance.now() - t0), truncatedRetry: false };
  }
  const server = q.server;
  if (!server) throw new DnsError('No resolver configured');
  const port = q.port ?? 53;
  if (q.transport === 'tcp') {
    const message = decodeMessage(await tcpQuery(server, port, query, left(), q.trusted));
    return { message, transport: 'tcp', server: `${server}:${port}`, rttMs: Math.round(performance.now() - t0), truncatedRetry: false };
  }
  let message = decodeMessage(await udpQuery(server, port, query, left(), q.trusted));
  let truncatedRetry = false;
  if (message.flags.tc) {
    truncatedRetry = true;
    message = decodeMessage(await tcpQuery(server, port, query, left(), q.trusted));
  }
  return { message, transport: truncatedRetry ? 'tcp' : 'udp', server: `${server}:${port}`, rttMs: Math.round(performance.now() - t0), truncatedRetry };
}
