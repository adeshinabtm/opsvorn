// Minimal X.509 issuance for the demo and tests: a throwaway CA that issues server certificates
// with chosen names, validity periods and key types. Not meant for production PKI.
import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { isIP } from 'node:net';
import { DAY_MS } from '../../shared/certs';

// ---- DER encoding

function length(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
}

const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
const set = (...parts: Buffer[]) => tlv(0x31, ...parts);
const octets = (b: Buffer) => tlv(0x04, b);
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
const NULL = Buffer.from([0x05, 0x00]);

function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [40 * a! + b!];
  for (const n of rest) {
    const groups = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) groups.unshift((v & 0x7f) | 0x80);
    out.push(...groups);
  }
  return tlv(0x06, Buffer.from(out));
}

function integer(bytes: Buffer): Buffer {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0 && !(bytes[i + 1]! & 0x80)) i++;
  const v = bytes.subarray(i);
  return tlv(0x02, v[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
}

function bits(b: Buffer, unused = 0): Buffer {
  return tlv(0x03, Buffer.from([unused]), b);
}

/** A named-bit-list BIT STRING (KeyUsage) with trailing zero bits trimmed, as DER requires. */
function namedBits(positions: number[]): Buffer {
  const nbytes = Math.floor(Math.max(...positions) / 8) + 1;
  const b = Buffer.alloc(nbytes);
  for (const p of positions) b[Math.floor(p / 8)] = (b[Math.floor(p / 8)] ?? 0) | (0x80 >> p % 8);
  const last = b[nbytes - 1]!;
  let unused = 0;
  while (unused < 7 && !(last & (1 << unused))) unused++;
  return bits(b, unused);
}

function time(ms: number): Buffer {
  const d = new Date(ms);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const rest = `${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  return y >= 1950 && y < 2050 ? tlv(0x17, Buffer.from(`${p2(y % 100)}${rest}`)) : tlv(0x18, Buffer.from(`${y}${rest}`));
}

function ipBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split('.').map(Number));
  const [head = '', tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...h, ...Array<string>(8 - h.length - t.length).fill('0'), ...t] : h;
  return Buffer.from(groups.flatMap((g) => [(parseInt(g, 16) >> 8) & 0xff, parseInt(g, 16) & 0xff]));
}

// ---- Certificates

export interface MintedCert {
  /** PEM certificate. */
  cert: string;
  /** PEM private key (PKCS#8). */
  key: string;
  x509: X509Certificate;
  privateKey: KeyObject;
  subject: { cn: string; o?: string };
  keyId: Buffer;
}

export interface MintOptions {
  cn: string;
  o?: string;
  /** DNS names and IP addresses; defaults to [cn] for server certificates. */
  sans?: string[];
  notBefore?: number;
  notAfter?: number;
  /** Default ec (P-256). */
  key?: 'ec' | 'ec384' | 'rsa2048' | 'rsa1024' | 'rsa3072';
  /** Signature hash used by the issuer. Default sha256. */
  hash?: 'sha256' | 'sha1';
  ocspUrl?: string;
  caIssuersUrl?: string;
  /** CRL distribution point (http URL). */
  crlUrl?: string;
  /** Issue a CA certificate. */
  ca?: boolean;
  serial?: Buffer;
}

function keyPair(kind: NonNullable<MintOptions['key']>): { privateKey: KeyObject; publicKey: KeyObject } {
  if (kind === 'ec' || kind === 'ec384') return generateKeyPairSync('ec', { namedCurve: kind === 'ec' ? 'P-256' : 'P-384' });
  return generateKeyPairSync('rsa', { modulusLength: Number(kind.slice(3)) });
}

function nameDer(n: { cn: string; o?: string }): Buffer {
  const rdn = (id: string, v: string) => set(seq(oid(id), utf8(v)));
  return seq(...(n.o ? [rdn('2.5.4.10', n.o)] : []), rdn('2.5.4.3', n.cn));
}

function signatureAlgorithm(key: KeyObject, hash: 'sha256' | 'sha1'): Buffer {
  if (key.asymmetricKeyType === 'ec') return seq(oid(hash === 'sha1' ? '1.2.840.10045.4.1' : '1.2.840.10045.4.3.2'));
  return seq(oid(hash === 'sha1' ? '1.2.840.113549.1.1.5' : '1.2.840.113549.1.1.11'), NULL);
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
}

function pem(der: Buffer): string {
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`;
}

/** Issues a certificate signed by `issuer` (self-signed when null). */
export function mintCert(issuer: MintedCert | null, opts: MintOptions): MintedCert {
  const now = Date.now();
  const { privateKey, publicKey } = keyPair(opts.key ?? 'ec');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyId = createHash('sha1').update(spki).digest();
  const subject = { cn: opts.cn, ...(opts.o ? { o: opts.o } : {}) };
  const signer = issuer?.privateKey ?? privateKey;
  const hash = opts.hash ?? 'sha256';
  const algorithm = signatureAlgorithm(signer, hash);
  const serial = Buffer.from(opts.serial ?? randomBytes(16));
  serial[0] = (serial[0] ?? 0) & 0x7f || 0x11;

  const exts: Buffer[] = [
    extension('2.5.29.19', true, opts.ca ? seq(bool(true)) : seq()),
    extension('2.5.29.15', true, namedBits(opts.ca ? [0, 5, 6] : publicKey.asymmetricKeyType === 'rsa' ? [0, 2] : [0])),
    extension('2.5.29.14', false, octets(keyId)),
    extension('2.5.29.35', false, seq(tlv(0x80, issuer?.keyId ?? keyId))),
  ];
  if (!opts.ca) {
    exts.push(extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))));
    const sans = opts.sans ?? [opts.cn];
    exts.push(extension('2.5.29.17', false, seq(...sans.map((n) => (isIP(n) ? tlv(0x87, ipBytes(n)) : tlv(0x82, Buffer.from(n, 'ascii')))))));
  }
  const access: Buffer[] = [];
  if (opts.ocspUrl) access.push(seq(oid('1.3.6.1.5.5.7.48.1'), tlv(0x86, Buffer.from(opts.ocspUrl, 'ascii'))));
  if (opts.caIssuersUrl) access.push(seq(oid('1.3.6.1.5.5.7.48.2'), tlv(0x86, Buffer.from(opts.caIssuersUrl, 'ascii'))));
  if (access.length) exts.push(extension('1.3.6.1.5.5.7.1.1', false, seq(...access)));
  // DistributionPoint { distributionPoint [0] { fullName [0] { uniformResourceIdentifier [6] } } }
  if (opts.crlUrl) exts.push(extension('2.5.29.31', false, seq(seq(tlv(0xa0, tlv(0xa0, tlv(0x86, Buffer.from(opts.crlUrl, 'ascii'))))))));

  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(serial),
    algorithm,
    nameDer(issuer?.subject ?? subject),
    seq(time(opts.notBefore ?? now - DAY_MS), time(opts.notAfter ?? now + 90 * DAY_MS)),
    nameDer(subject),
    spki,
    tlv(0xa3, seq(...exts)),
  );
  const signature = sign(hash, tbs, signer);
  const der = seq(tbs, algorithm, bits(signature));
  return {
    cert: pem(der),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    x509: new X509Certificate(der),
    privateKey,
    subject,
    keyId,
  };
}

export interface MintCrlEntry {
  /** Serial of the revoked certificate (as minted: a Buffer, or hex). */
  serial: Buffer | string;
  revokedAt?: number;
  /** RFC 5280 CRLReason code, e.g. 1 = keyCompromise. */
  reason?: number;
}

/** A DER CertificateList (v2) signed by `issuer`. */
export function mintCrl(issuer: MintedCert, revoked: MintCrlEntry[], opts: { thisUpdate?: number; nextUpdate?: number | null; hash?: 'sha256' | 'sha1' } = {}): Buffer {
  const now = Date.now();
  const hash = opts.hash ?? 'sha256';
  const algorithm = signatureAlgorithm(issuer.privateKey, hash);
  const entries = revoked.map((e) => {
    const serial = typeof e.serial === 'string' ? Buffer.from(e.serial.length % 2 ? `0${e.serial}` : e.serial, 'hex') : e.serial;
    const reason = e.reason === undefined ? [] : [seq(extension('2.5.29.21', false, tlv(0x0a, Buffer.from([e.reason]))))];
    return seq(integer(serial), time(e.revokedAt ?? now - DAY_MS), ...reason);
  });
  const nextUpdate = opts.nextUpdate === undefined ? now + 7 * DAY_MS : opts.nextUpdate;
  const tbs = seq(
    integer(Buffer.from([1])),
    algorithm,
    nameDer(issuer.subject),
    time(opts.thisUpdate ?? now - 3600_000),
    ...(nextUpdate === null ? [] : [time(nextUpdate)]),
    ...(entries.length ? [seq(...entries)] : []),
    tlv(0xa0, seq(extension('2.5.29.35', false, seq(tlv(0x80, issuer.keyId))), extension('2.5.29.20', false, integer(Buffer.from([1]))))),
  );
  return seq(tbs, algorithm, bits(sign(hash, tbs, issuer.privateKey)));
}

/** A self-signed root CA. */
export function mintCa(cn: string, o?: string, years = 20): MintedCert {
  const now = Date.now();
  return mintCert(null, { cn, ...(o ? { o } : {}), ca: true, notBefore: now - 365 * DAY_MS, notAfter: now + years * 365 * DAY_MS });
}
