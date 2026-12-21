// IP address helpers: binary formatting, CIDR parsing and matching, IPv4 range expansion.
import net from 'node:net';

export function ipv4FromBytes(buf: Buffer, offset: number): string {
  return `${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`;
}

/** RFC 5952 text of a 16-byte IPv6 address (IPv4-mapped addresses come back as IPv4). */
export function ipv6FromBytes(buf: Buffer, offset: number): string {
  const groups: number[] = [];
  for (let i = 0; i < 8; i++) groups.push(buf.readUInt16BE(offset + i * 2));
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return ipv4FromBytes(buf, offset + 12);
  return formatV6(groups);
}

function formatV6(groups: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart < 0) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}

function v4Value(ip: string): bigint | null {
  if (net.isIPv4(ip) === false) return null;
  const p = ip.split('.').map(Number);
  return BigInt(((p[0]! << 24) >>> 0) + (p[1]! << 16) + (p[2]! << 8) + p[3]!);
}

function v6Value(ip: string): bigint | null {
  if (!net.isIPv6(ip)) return null;
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = v4Value(s.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [Number(v4 >> 16n), Number(v4 & 0xffffn)];
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const [head, rest] = s.split('::') as [string, string | undefined];
  const hs = head ? head.split(':') : [];
  const rs = rest !== undefined && rest !== '' ? rest.split(':') : [];
  const fill = rest === undefined ? 0 : 8 - hs.length - rs.length;
  const groups = [...hs, ...Array<string>(Math.max(0, fill)).fill('0'), ...rs].map((g) => parseInt(g || '0', 16));
  if (tail.length) groups.splice(6, 2, ...tail);
  let v = 0n;
  for (const g of groups) v = (v << 16n) | BigInt(g);
  return v;
}

export interface ParsedIp {
  family: 4 | 6;
  value: bigint;
}

export function parseIp(ip: string): ParsedIp | null {
  const v4 = v4Value(ip);
  if (v4 !== null) return { family: 4, value: v4 };
  const v6 = v6Value(ip);
  if (v6 === null) return null;
  // IPv4-mapped IPv6 matches IPv4 blocks.
  if (v6 >> 32n === 0xffffn) return { family: 4, value: v6 & 0xffffffffn };
  return { family: 6, value: v6 };
}

/** Canonical text form (lowercase, compressed IPv6, IPv4-mapped as IPv4); null when invalid. */
export function normalizeIp(ip: string): string | null {
  const p = parseIp(ip.trim());
  if (!p) return null;
  if (p.family === 4) {
    const v = Number(p.value);
    return `${(v >>> 24) & 255}.${(v >>> 16) & 255}.${(v >>> 8) & 255}.${v & 255}`;
  }
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((p.value >> BigInt(i * 16)) & 0xffffn));
  return formatV6(groups);
}

export interface Cidr {
  family: 4 | 6;
  base: bigint;
  prefix: number;
  /** Canonical text ("10.0.0.0/8", "10.0.1.5" for a single address). */
  text: string;
}

/** Parses "10.0.0.0/8", "2001:db8::/32" or a single address (host route). */
export function parseCidr(input: string): Cidr | null {
  const s = input.trim();
  const slash = s.indexOf('/');
  const ip = slash >= 0 ? s.slice(0, slash) : s;
  const p = parseIp(ip);
  if (!p) return null;
  const bits = p.family === 4 ? 32 : 128;
  const prefix = slash >= 0 ? Number(s.slice(slash + 1)) : bits;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits || (slash >= 0 && !/^\d+$/.test(s.slice(slash + 1)))) return null;
  const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix);
  const base = p.value & mask;
  const addr = normalizeFromValue(p.family, base);
  return { family: p.family, base, prefix, text: prefix === bits ? addr : `${addr}/${prefix}` };
}

function normalizeFromValue(family: 4 | 6, v: bigint): string {
  if (family === 4) {
    const n = Number(v);
    return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`;
  }
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((v >> BigInt(i * 16)) & 0xffffn));
  return formatV6(groups);
}

export function cidrContains(c: Cidr, ip: ParsedIp): boolean {
  if (c.family !== ip.family) return false;
  const bits = c.family === 4 ? 32 : 128;
  if (c.prefix === 0) return true;
  const shift = BigInt(bits - c.prefix);
  return ip.value >> shift === c.base >> shift;
}

/** Every address of an IPv4 block (network and broadcast excluded for /30 and larger). */
export function expandIpv4(cidr: string, max: number): string[] {
  const c = parseCidr(cidr);
  if (!c || c.family !== 4) throw new Error('Discovery supports IPv4 addresses and blocks (e.g. 10.0.0.0/24)');
  const size = 2 ** (32 - c.prefix);
  if (size > max) throw new Error(`A /${c.prefix} has ${size} addresses; scan at most ${max} at a time (a /${32 - Math.floor(Math.log2(max))} or smaller)`);
  const start = Number(c.base);
  const out: string[] = [];
  for (let i = 0; i < size; i++) {
    if (size >= 4 && (i === 0 || i === size - 1)) continue;
    out.push(normalizeFromValue(4, BigInt(start + i)));
  }
  return out;
}
