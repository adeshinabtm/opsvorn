// IP allowlists (IPv4/IPv6 CIDRs) and the private-address guard for public webhook targets.
import net from 'node:net';

interface Cidr {
  bytes: Uint8Array;
  prefix: number;
}

function ipv4Bytes(ip: string): Uint8Array | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out[i] = n;
  }
  return out;
}

function ipv6Bytes(ip: string): Uint8Array | null {
  let text = ip;
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  // A trailing dotted quad (::ffff:1.2.3.4) becomes two hextets.
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.') && lastColon >= 0) {
    const v4 = ipv4Bytes(text.slice(lastColon + 1));
    if (!v4) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i]!;
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    const n = parseInt(g, 16);
    out[i * 2] = n >> 8;
    out[i * 2 + 1] = n & 0xff;
  }
  return out;
}

/** IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are compared as IPv4. */
function addressBytes(ip: string): Uint8Array | null {
  const kind = net.isIP(ip.split('%')[0]!);
  if (kind === 4) return ipv4Bytes(ip);
  if (kind !== 6) return null;
  const bytes = ipv6Bytes(ip);
  if (bytes && bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12);
  return bytes;
}

export function parseCidr(value: string): Cidr | null {
  const text = value.trim();
  if (!text) return null;
  const [addr, bits, extra] = text.split('/');
  if (extra !== undefined || !addr) return null;
  const bytes = addressBytes(addr);
  if (!bytes) return null;
  const max = bytes.length * 8;
  let prefix = max;
  if (bits !== undefined) {
    if (!/^\d{1,3}$/.test(bits)) return null;
    prefix = Number(bits);
    // An IPv4-mapped IPv6 prefix (::ffff:10.0.0.0/104) counts the 96 mapped bits.
    if (bytes.length === 4 && net.isIP(addr) === 6) prefix -= 96;
    if (prefix < 0 || prefix > max) return null;
  }
  return { bytes, prefix };
}

function contains(cidr: Cidr, ip: Uint8Array): boolean {
  if (cidr.bytes.length !== ip.length) return false;
  let bits = cidr.prefix;
  for (let i = 0; i < ip.length && bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((cidr.bytes[i]! & mask) !== (ip[i]! & mask)) return false;
  }
  return true;
}

export const isValidCidr = (value: string) => parseCidr(value) !== null;

export function ipInList(ip: string | undefined, list: string[]): boolean {
  if (!ip) return false;
  const bytes = addressBytes(ip);
  if (!bytes) return false;
  return list.some((entry) => {
    const cidr = parseCidr(entry);
    return cidr ? contains(cidr, bytes) : false;
  });
}

const PRIVATE_RANGES = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/3',
  '::/128',
  '::1/128',
  '64:ff9b::/96',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
].map((c) => parseCidr(c)!);

/** Loopback, private, link-local, CGNAT, multicast and reserved addresses. */
export function isPrivateAddress(ip: string): boolean {
  const bytes = addressBytes(ip);
  if (!bytes) return true;
  return PRIVATE_RANGES.some((c) => contains(c, bytes));
}
