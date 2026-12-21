// IPv4/IPv6 parsing, canonical formatting, CIDR matching and private-range checks for the attack
// detector and the edge denylist.

export interface IpNet {
  /** 4 or 6 */
  version: 4 | 6;
  /** Address bytes (4 or 16). */
  bytes: number[];
  prefix: number;
}

function parseV4(s: string): number[] | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function parseV6(input: string): number[] | null {
  let s = input.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(':')) return null;
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  const lastPart = s.slice(lastColon + 1);
  if (lastPart.includes('.')) {
    const v4 = parseV4(lastPart);
    if (!v4) return null;
    tail = v4;
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (h: string) => (h === '' ? [] : h.split(':'));
  const head = groups(halves[0]!);
  const rest = halves.length === 2 ? groups(halves[1]!) : [];
  const total = head.length + rest.length;
  if (halves.length === 1 && total !== 8) return null;
  if (halves.length === 2 && total > 7) return null;
  const words = [...head, ...Array(8 - total).fill('0'), ...rest];
  const bytes: number[] = [];
  for (const w of words) {
    if (!/^[0-9a-f]{1,4}$/.test(w)) return null;
    const n = parseInt(w, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

/** Parses an address ("203.0.113.7", "2001:db8::1", "::ffff:10.0.0.1") into bytes; IPv4-mapped IPv6 becomes IPv4. */
export function parseIp(raw: string): { version: 4 | 6; bytes: number[] } | null {
  let s = raw.trim();
  if (s.startsWith('[')) s = s.slice(1, s.indexOf(']') > 0 ? s.indexOf(']') : undefined);
  const v4 = parseV4(s);
  if (v4) return { version: 4, bytes: v4 };
  const v6 = parseV6(s);
  if (!v6) return null;
  if (v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff) return { version: 4, bytes: v6.slice(12) };
  return { version: 6, bytes: v6 };
}

function formatV6(bytes: number[]): string {
  const words: number[] = [];
  for (let i = 0; i < 16; i += 2) words.push((bytes[i]! << 8) | bytes[i + 1]!);
  // RFC 5952: compress the longest run (>= 2) of zero words, the first one on ties.
  let best = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (words[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && words[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = words.map((w) => w.toString(16));
  if (best < 0) return hex.join(':');
  return `${hex.slice(0, best).join(':')}::${hex.slice(best + bestLen).join(':')}`;
}

export function formatIp(ip: { version: 4 | 6; bytes: number[] }): string {
  return ip.version === 4 ? ip.bytes.join('.') : formatV6(ip.bytes);
}

/** Canonical form of an address, or null when it is not an IP address. */
export function normalizeIp(raw: string): string | null {
  const ip = parseIp(raw);
  return ip ? formatIp(ip) : null;
}

/** Parses "10.0.0.0/8", "2001:db8::/32" or a bare address (a /32 or /128), zeroing host bits. */
export function parseCidr(raw: string): IpNet | null {
  const [addr, len, extra] = raw.trim().split('/');
  if (extra !== undefined || !addr) return null;
  const ip = parseIp(addr);
  if (!ip) return null;
  const max = ip.version === 4 ? 32 : 128;
  let prefix = max;
  if (len !== undefined) {
    if (!/^\d{1,3}$/.test(len)) return null;
    prefix = Number(len);
    // A mapped IPv4 written as IPv6 CIDR (::ffff:10.0.0.0/104) keeps its IPv4 meaning.
    if (ip.version === 4 && addr.includes(':')) prefix -= 96;
    if (prefix < 0 || prefix > max) return null;
  }
  const bytes = ip.bytes.map((b, i) => {
    const bits = Math.max(0, Math.min(8, prefix - i * 8));
    return bits === 8 ? b : b & ((0xff << (8 - bits)) & 0xff);
  });
  return { version: ip.version, bytes, prefix };
}

/** Canonical CIDR text: bare address for host routes ("1.2.3.4", not "1.2.3.4/32"). */
export function formatCidr(net: IpNet): string {
  const addr = formatIp(net);
  return net.prefix === (net.version === 4 ? 32 : 128) ? addr : `${addr}/${net.prefix}`;
}

export function normalizeCidr(raw: string): string | null {
  const net = parseCidr(raw);
  return net ? formatCidr(net) : null;
}

export function cidrContains(net: IpNet, ip: { version: 4 | 6; bytes: number[] }): boolean {
  if (net.version !== ip.version) return false;
  for (let i = 0; i < net.bytes.length; i++) {
    const bits = Math.max(0, Math.min(8, net.prefix - i * 8));
    if (bits === 0) return true;
    const mask = (0xff << (8 - bits)) & 0xff;
    if ((ip.bytes[i]! & mask) !== net.bytes[i]) return false;
  }
  return true;
}

export function matchesAny(ip: string, nets: IpNet[]): boolean {
  const parsed = parseIp(ip);
  return parsed ? nets.some((n) => cidrContains(n, parsed)) : false;
}

const PRIVATE = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '100.64.0.0/10',
  '0.0.0.0/8',
  '::1/128',
  '::/128',
  'fc00::/7',
  'fe80::/10',
].map((c) => parseCidr(c)!);

/** Loopback, private, link-local and carrier-grade NAT addresses. */
export function isPrivateIp(raw: string): boolean {
  return matchesAny(raw, PRIVATE);
}

/**
 * The client address of a request: the first public address of X-Forwarded-For when present
 * (proxies append to the right), else the peer address.
 */
export function clientIp(candidates: Array<unknown>, forwardedFor?: unknown): string | null {
  const fwd = Array.isArray(forwardedFor) ? forwardedFor.join(',') : typeof forwardedFor === 'string' ? forwardedFor : '';
  if (fwd) {
    const list = fwd
      .split(',')
      .map((s) => normalizeIp(stripPort(s.trim())))
      .filter((s): s is string => Boolean(s));
    const pub = list.find((s) => !isPrivateIp(s));
    if (pub) return pub;
    if (list[0]) return list[0];
  }
  for (const c of candidates) {
    if (typeof c !== 'string' || !c) continue;
    const n = normalizeIp(stripPort(c.trim()));
    if (n) return n;
  }
  return null;
}

/** "1.2.3.4:5678" → "1.2.3.4", "[2001:db8::1]:443" → "2001:db8::1"; bare IPv6 is left alone. */
function stripPort(s: string): string {
  const v4 = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(s);
  if (v4) return v4[1]!;
  const v6 = /^\[([^\]]+)\](?::\d+)?$/.exec(s);
  return v6 ? v6[1]! : s;
}
