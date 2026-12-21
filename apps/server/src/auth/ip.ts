// IPv4/IPv6 CIDR parsing and matching for API key IP allowlists.

export interface Cidr {
  v: 4 | 6;
  /** Address as a 32- or 128-bit integer. */
  addr: bigint;
  bits: number;
}

function parseV4(s: string): bigint | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = (n << 8n) | BigInt(Number(p));
  }
  return n;
}

function parseV6(s: string): bigint | null {
  let text = s.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  // Embedded IPv4 tail (::ffff:10.0.0.1).
  const lastColon = text.lastIndexOf(':');
  let tail: number[] = [];
  if (text.includes('.') && lastColon >= 0) {
    const v4 = parseV4(text.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [Number(v4 >> 16n), Number(v4 & 0xffffn)];
    const head = text.slice(0, lastColon);
    text = head.endsWith(':') ? `${head}:` : head;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (h: string) => (h === '' ? [] : h.split(':'));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  const groups: number[] = [];
  for (const g of [...head, ...rest]) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
  }
  const explicit = head.length + rest.length + tail.length;
  if (halves.length === 2) {
    if (explicit > 7) return null;
    groups.push(...head.map((g) => parseInt(g, 16)), ...new Array<number>(8 - explicit).fill(0), ...rest.map((g) => parseInt(g, 16)), ...tail);
  } else {
    if (explicit !== 8) return null;
    groups.push(...head.map((g) => parseInt(g, 16)), ...tail);
  }
  return groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
}

/** Parses an address; IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) become IPv4. */
export function parseIp(s: string): { v: 4 | 6; addr: bigint } | null {
  const text = s.trim();
  const v4 = parseV4(text);
  if (v4 !== null) return { v: 4, addr: v4 };
  const v6 = parseV6(text);
  if (v6 === null) return null;
  if (v6 >> 32n === 0xffffn) return { v: 4, addr: v6 & 0xffffffffn };
  return { v: 6, addr: v6 };
}

export function parseCidr(s: string): Cidr | null {
  const [ip, len, extra] = s.trim().split('/');
  if (extra !== undefined || !ip) return null;
  const parsed = parseIp(ip);
  if (!parsed) return null;
  const max = parsed.v === 4 ? 32 : 128;
  // A mapped address with an IPv6 prefix length counts from the IPv4 part.
  let bits = len === undefined ? max : /^\d{1,3}$/.test(len) ? Number(len) : NaN;
  if (parsed.v === 4 && ip.includes(':') && len !== undefined) bits -= 96;
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  return { v: parsed.v, addr: parsed.addr, bits };
}

export function cidrContains(cidr: Cidr, ip: string): boolean {
  const parsed = parseIp(ip);
  if (!parsed || parsed.v !== cidr.v) return false;
  const width = BigInt(cidr.v === 4 ? 32 : 128);
  const shift = width - BigInt(cidr.bits);
  return parsed.addr >> shift === cidr.addr >> shift;
}

export function ipAllowed(ip: string, allowlist: string[]): boolean {
  if (!allowlist.length) return true;
  return allowlist.some((entry) => {
    const cidr = parseCidr(entry);
    return cidr ? cidrContains(cidr, ip) : false;
  });
}

/** Canonical text of a CIDR entry (for display and storage). */
export function formatCidr(s: string): string | null {
  const cidr = parseCidr(s);
  if (!cidr) return null;
  const width = cidr.v === 4 ? 32 : 128;
  const masked = cidr.bits === 0 ? 0n : (cidr.addr >> BigInt(width - cidr.bits)) << BigInt(width - cidr.bits);
  let text: string;
  if (cidr.v === 4) {
    text = [24n, 16n, 8n, 0n].map((sh) => String((masked >> sh) & 0xffn)).join('.');
  } else {
    const groups = Array.from({ length: 8 }, (_, i) => Number((masked >> BigInt(112 - i * 16)) & 0xffffn));
    // Compress the longest run of zero groups.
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
    text = bestStart < 0 ? hex.join(':') : `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
  }
  return cidr.bits === width ? text : `${text}/${cidr.bits}`;
}
