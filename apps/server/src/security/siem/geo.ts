// IP address parsing, private ranges, CIDR matching and an offline table of country centroids
// (approximate geographic centres, rounded) used to place logins when only a country is known.

export interface ParsedIp {
  version: 4 | 6;
  /** 32 or 128 bit value. */
  value: bigint;
}

function parseV4(s: string): bigint | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let v = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255 || (p.length > 1 && p.startsWith('0'))) return null;
    v = (v << 8n) | BigInt(n);
  }
  return v;
}

function parseV6(s: string): bigint | null {
  let text = s;
  let tail: bigint | null = null;
  // IPv4-mapped / embedded IPv4 suffix (::ffff:1.2.3.4).
  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0 && text.slice(lastColon + 1).includes('.')) {
    tail = parseV4(text.slice(lastColon + 1));
    if (tail === null) return null;
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (halves.length === 2 ? groups < 1 : head.length !== 8) return null;
  const all = [...head, ...Array<string>(groups).fill('0'), ...rest];
  let v = 0n;
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    v = (v << 16n) | BigInt(Number.parseInt(g, 16));
  }
  if (tail !== null) v = (v & ~0xffffffffn) | tail;
  return v;
}

/** Parses an IPv4 or IPv6 address (brackets and an IPv6 zone are tolerated). */
export function parseIp(raw: string): ParsedIp | null {
  let s = raw.trim();
  if (!s || s.length > 64) return null;
  if (s.startsWith('[') && s.includes(']')) s = s.slice(1, s.indexOf(']'));
  const zone = s.indexOf('%');
  if (zone > 0) s = s.slice(0, zone);
  if (s.includes(':')) {
    const v = parseV6(s);
    return v === null ? null : { version: 6, value: v };
  }
  const v = parseV4(s);
  return v === null ? null : { version: 4, value: v };
}

export function formatIp(ip: ParsedIp): string {
  if (ip.version === 4) {
    const v = Number(ip.value);
    return [24, 16, 8, 0].map((s) => (v >>> s) & 255).join('.');
  }
  const groups: string[] = [];
  for (let i = 7; i >= 0; i--) groups.push(((ip.value >> BigInt(i * 16)) & 0xffffn).toString(16));
  // Compress the longest run of zero groups (RFC 5952).
  let best = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== '0') {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === '0') j++;
    if (j - i > bestLen && j - i > 1) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  if (best < 0) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
}

export interface Cidr {
  version: 4 | 6;
  network: bigint;
  prefix: number;
}

export function parseCidr(raw: string): Cidr | null {
  const [addr, bits, extra] = raw.trim().split('/');
  if (extra !== undefined || !addr || bits === undefined || !/^\d{1,3}$/.test(bits)) return null;
  const ip = parseIp(addr);
  if (!ip) return null;
  const width = ip.version === 4 ? 32 : 128;
  const prefix = Number(bits);
  if (prefix > width) return null;
  const mask = prefix === 0 ? 0n : ((1n << BigInt(prefix)) - 1n) << BigInt(width - prefix);
  return { version: ip.version, network: ip.value & mask, prefix };
}

export function formatCidr(c: Cidr): string {
  return `${formatIp({ version: c.version, value: c.network })}/${c.prefix}`;
}

export function cidrContains(c: Cidr, ip: ParsedIp): boolean {
  if (c.version !== ip.version) return false;
  const width = c.version === 4 ? 32 : 128;
  const shift = BigInt(width - c.prefix);
  return ip.value >> shift === c.network >> shift;
}

const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '0.0.0.0/8', '::1/128', 'fc00::/7', 'fe80::/10', '::/128']
  .map(parseCidr)
  .filter((c): c is Cidr => c !== null);

/** Loopback, private, link-local and carrier-grade NAT addresses (never geolocated). */
export function isPrivateIp(raw: string): boolean {
  const ip = parseIp(raw);
  if (!ip) return false;
  return PRIVATE.some((c) => cidrContains(c, ip));
}

/** Great-circle distance in kilometres. */
export function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** ISO 3166-1 alpha-2 code → [latitude, longitude, name]. */
const COUNTRIES: Record<string, [number, number, string]> = {
  US: [39.8, -98.6, 'United States'],
  CA: [56.1, -106.3, 'Canada'],
  MX: [23.6, -102.6, 'Mexico'],
  BR: [-14.2, -51.9, 'Brazil'],
  AR: [-38.4, -63.6, 'Argentina'],
  CL: [-35.7, -71.5, 'Chile'],
  CO: [4.6, -74.3, 'Colombia'],
  PE: [-9.2, -75.0, 'Peru'],
  VE: [6.4, -66.6, 'Venezuela'],
  EC: [-1.8, -78.2, 'Ecuador'],
  UY: [-32.5, -55.8, 'Uruguay'],
  PY: [-23.4, -58.4, 'Paraguay'],
  BO: [-16.3, -63.6, 'Bolivia'],
  CR: [9.7, -83.8, 'Costa Rica'],
  PA: [8.5, -80.8, 'Panama'],
  GT: [15.8, -90.2, 'Guatemala'],
  CU: [21.5, -77.8, 'Cuba'],
  DO: [18.7, -70.2, 'Dominican Republic'],
  JM: [18.1, -77.3, 'Jamaica'],
  PR: [18.2, -66.6, 'Puerto Rico'],
  GB: [54.0, -2.5, 'United Kingdom'],
  IE: [53.4, -8.2, 'Ireland'],
  FR: [46.2, 2.2, 'France'],
  DE: [51.2, 10.5, 'Germany'],
  NL: [52.1, 5.3, 'Netherlands'],
  BE: [50.5, 4.5, 'Belgium'],
  LU: [49.8, 6.1, 'Luxembourg'],
  CH: [46.8, 8.2, 'Switzerland'],
  AT: [47.5, 14.6, 'Austria'],
  ES: [40.5, -3.7, 'Spain'],
  PT: [39.4, -8.2, 'Portugal'],
  IT: [41.9, 12.6, 'Italy'],
  GR: [39.1, 21.8, 'Greece'],
  PL: [51.9, 19.1, 'Poland'],
  CZ: [49.8, 15.5, 'Czechia'],
  SK: [48.7, 19.7, 'Slovakia'],
  HU: [47.2, 19.5, 'Hungary'],
  RO: [45.9, 25.0, 'Romania'],
  BG: [42.7, 25.5, 'Bulgaria'],
  RS: [44.0, 21.0, 'Serbia'],
  HR: [45.1, 15.2, 'Croatia'],
  SI: [46.2, 14.9, 'Slovenia'],
  BA: [43.9, 17.7, 'Bosnia and Herzegovina'],
  AL: [41.2, 20.2, 'Albania'],
  MK: [41.6, 21.7, 'North Macedonia'],
  DK: [56.3, 9.5, 'Denmark'],
  NO: [60.5, 8.5, 'Norway'],
  SE: [60.1, 18.6, 'Sweden'],
  FI: [61.9, 25.7, 'Finland'],
  IS: [65.0, -19.0, 'Iceland'],
  EE: [58.6, 25.0, 'Estonia'],
  LV: [56.9, 24.6, 'Latvia'],
  LT: [55.2, 23.9, 'Lithuania'],
  BY: [53.7, 28.0, 'Belarus'],
  UA: [48.4, 31.2, 'Ukraine'],
  MD: [47.4, 28.4, 'Moldova'],
  RU: [61.5, 105.3, 'Russia'],
  TR: [39.0, 35.2, 'Turkey'],
  CY: [35.1, 33.4, 'Cyprus'],
  MT: [35.9, 14.4, 'Malta'],
  IL: [31.0, 34.9, 'Israel'],
  JO: [30.6, 36.2, 'Jordan'],
  LB: [33.9, 35.9, 'Lebanon'],
  SY: [34.8, 39.0, 'Syria'],
  IQ: [33.2, 43.7, 'Iraq'],
  IR: [32.4, 53.7, 'Iran'],
  SA: [23.9, 45.1, 'Saudi Arabia'],
  AE: [23.4, 53.8, 'United Arab Emirates'],
  QA: [25.4, 51.2, 'Qatar'],
  KW: [29.3, 47.5, 'Kuwait'],
  BH: [26.0, 50.6, 'Bahrain'],
  OM: [21.5, 55.9, 'Oman'],
  YE: [15.6, 48.5, 'Yemen'],
  AF: [33.9, 67.7, 'Afghanistan'],
  PK: [30.4, 69.3, 'Pakistan'],
  IN: [20.6, 79.0, 'India'],
  BD: [23.7, 90.4, 'Bangladesh'],
  LK: [7.9, 80.8, 'Sri Lanka'],
  NP: [28.4, 84.1, 'Nepal'],
  CN: [35.9, 104.2, 'China'],
  HK: [22.3, 114.2, 'Hong Kong'],
  TW: [23.7, 121.0, 'Taiwan'],
  JP: [36.2, 138.3, 'Japan'],
  KR: [35.9, 127.8, 'South Korea'],
  KP: [40.3, 127.5, 'North Korea'],
  MN: [46.9, 103.8, 'Mongolia'],
  KZ: [48.0, 66.9, 'Kazakhstan'],
  UZ: [41.4, 64.6, 'Uzbekistan'],
  KG: [41.2, 74.8, 'Kyrgyzstan'],
  AZ: [40.1, 47.6, 'Azerbaijan'],
  GE: [42.3, 43.4, 'Georgia'],
  AM: [40.1, 45.0, 'Armenia'],
  VN: [14.1, 108.3, 'Vietnam'],
  TH: [15.9, 101.0, 'Thailand'],
  MY: [4.2, 102.0, 'Malaysia'],
  SG: [1.35, 103.8, 'Singapore'],
  ID: [-0.8, 113.9, 'Indonesia'],
  PH: [12.9, 121.8, 'Philippines'],
  MM: [21.9, 96.0, 'Myanmar'],
  KH: [12.6, 105.0, 'Cambodia'],
  AU: [-25.3, 133.8, 'Australia'],
  NZ: [-40.9, 174.9, 'New Zealand'],
  EG: [26.8, 30.8, 'Egypt'],
  LY: [26.3, 17.2, 'Libya'],
  TN: [33.9, 9.5, 'Tunisia'],
  DZ: [28.0, 1.7, 'Algeria'],
  MA: [31.8, -7.1, 'Morocco'],
  NG: [9.1, 8.7, 'Nigeria'],
  GH: [7.9, -1.0, 'Ghana'],
  CI: [7.5, -5.5, "Côte d'Ivoire"],
  SN: [14.5, -14.5, 'Senegal'],
  KE: [0.0, 37.9, 'Kenya'],
  ET: [9.1, 40.5, 'Ethiopia'],
  TZ: [-6.4, 34.9, 'Tanzania'],
  UG: [1.4, 32.3, 'Uganda'],
  RW: [-1.9, 29.9, 'Rwanda'],
  ZA: [-30.6, 22.9, 'South Africa'],
  ZW: [-19.0, 29.2, 'Zimbabwe'],
  ZM: [-13.1, 27.8, 'Zambia'],
  AO: [-11.2, 17.9, 'Angola'],
  CM: [7.4, 12.4, 'Cameroon'],
  CD: [-4.0, 21.8, 'DR Congo'],
  SD: [12.9, 30.2, 'Sudan'],
  MZ: [-18.7, 35.5, 'Mozambique'],
  MG: [-18.8, 46.9, 'Madagascar'],
  BW: [-22.3, 24.7, 'Botswana'],
  NA: [-23.0, 18.5, 'Namibia'],
};

const BY_NAME = new Map(Object.entries(COUNTRIES).map(([code, [, , name]]) => [name.toLowerCase(), code]));
BY_NAME.set('usa', 'US');
BY_NAME.set('united states of america', 'US');
BY_NAME.set('uk', 'GB');
BY_NAME.set('great britain', 'GB');
BY_NAME.set('england', 'GB');
BY_NAME.set('russian federation', 'RU');
BY_NAME.set('korea, republic of', 'KR');
BY_NAME.set('czech republic', 'CZ');

/** ISO code for a country code or (English) name, or null when unknown. */
export function countryCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  if (/^[a-z]{2}$/i.test(s)) {
    const code = s.toUpperCase();
    return COUNTRIES[code] ? code : null;
  }
  return BY_NAME.get(s.toLowerCase()) ?? null;
}

export function countryName(code: string): string {
  return COUNTRIES[code.toUpperCase()]?.[2] ?? code;
}

export function countryCentroid(code: string): { lat: number; lon: number } | null {
  const c = COUNTRIES[code.toUpperCase()];
  return c ? { lat: c[0], lon: c[1] } : null;
}

export function countryCount(): number {
  return Object.keys(COUNTRIES).length;
}
