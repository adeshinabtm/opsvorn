// Minimal DER reader for the few X.509/OCSP/TLS fields node:crypto does not expose: certificate
// signature algorithms, stapled OCSP responses, OCSP request encoding, CRL distribution points and
// CRLs, PKCS#7 certificate bundles (AIA downloads) and the plaintext TLS 1.2 Certificate message
// (the chain in the order the server sent it).

import crypto from 'node:crypto';

export interface Tlv {
  tag: number;
  /** Offset of the value. */
  start: number;
  /** Offset just past the value. */
  end: number;
  /** Offset of the tag byte. */
  offset: number;
}

export function readTlv(buf: Buffer, offset: number): Tlv {
  if (offset + 2 > buf.length) throw new Error('DER: truncated');
  const tag = buf[offset]!;
  if ((tag & 0x1f) === 0x1f) throw new Error('DER: high tag numbers are not supported');
  let len = buf[offset + 1]!;
  let p = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || p + n > buf.length) throw new Error('DER: bad length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[p + i]!;
    p += n;
  }
  if (p + len > buf.length) throw new Error('DER: truncated value');
  return { tag, start: p, end: p + len, offset };
}

export function children(buf: Buffer, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let p = parent.start;
  while (p < parent.end) {
    const t = readTlv(buf, p);
    out.push(t);
    p = t.end;
  }
  return out;
}

export function decodeOid(buf: Buffer, t: Tlv): string {
  const bytes = buf.subarray(t.start, t.end);
  if (!bytes.length) return '';
  const parts: number[] = [Math.floor(bytes[0]! / 40), bytes[0]! % 40];
  let v = 0;
  for (let i = 1; i < bytes.length; i++) {
    v = v * 128 + (bytes[i]! & 0x7f);
    if (!(bytes[i]! & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join('.');
}

const SIG_ALGS: Record<string, { name: string; hash: string | null }> = {
  '1.2.840.113549.1.1.4': { name: 'md5WithRSAEncryption', hash: 'md5' },
  '1.2.840.113549.1.1.5': { name: 'sha1WithRSAEncryption', hash: 'sha1' },
  '1.2.840.113549.1.1.10': { name: 'rsassaPss', hash: null },
  '1.2.840.113549.1.1.11': { name: 'sha256WithRSAEncryption', hash: 'sha256' },
  '1.2.840.113549.1.1.12': { name: 'sha384WithRSAEncryption', hash: 'sha384' },
  '1.2.840.113549.1.1.13': { name: 'sha512WithRSAEncryption', hash: 'sha512' },
  '1.2.840.113549.1.1.14': { name: 'sha224WithRSAEncryption', hash: 'sha224' },
  '1.2.840.10045.4.1': { name: 'ecdsa-with-SHA1', hash: 'sha1' },
  '1.2.840.10045.4.3.1': { name: 'ecdsa-with-SHA224', hash: 'sha224' },
  '1.2.840.10045.4.3.2': { name: 'ecdsa-with-SHA256', hash: 'sha256' },
  '1.2.840.10045.4.3.3': { name: 'ecdsa-with-SHA384', hash: 'sha384' },
  '1.2.840.10045.4.3.4': { name: 'ecdsa-with-SHA512', hash: 'sha512' },
  '1.3.101.112': { name: 'Ed25519', hash: 'intrinsic' },
  '1.3.101.113': { name: 'Ed448', hash: 'intrinsic' },
  '1.2.840.10040.4.3': { name: 'dsa-with-sha1', hash: 'sha1' },
  '2.16.840.1.101.3.4.3.2': { name: 'dsa-with-sha256', hash: 'sha256' },
};

const PSS_HASHES: Record<string, string> = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
};

/** A signature AlgorithmIdentifier (certificates, CRLs). */
function algorithmOf(der: Buffer, algId: Tlv): { oid: string; name: string; hash: string | null } {
  const [oidTlv, params] = children(der, algId);
  if (!oidTlv || oidTlv.tag !== 0x06) return { oid: '', name: 'unknown', hash: null };
  const oid = decodeOid(der, oidTlv);
  const known = SIG_ALGS[oid];
  if (!known) return { oid, name: oid, hash: null };
  if (oid === '1.2.840.113549.1.1.10') {
    // RSASSA-PSS-params: [0] hashAlgorithm (default SHA-1).
    let hash = 'sha1';
    if (params && params.tag === 0x30) {
      const h = children(der, params).find((c) => c.tag === 0xa0);
      if (h) {
        const alg = children(der, h)[0];
        const o = alg && children(der, alg)[0];
        if (o && o.tag === 0x06) hash = PSS_HASHES[decodeOid(der, o)] ?? 'unknown';
      }
    }
    return { oid, name: `rsassaPss (${hash})`, hash };
  }
  return { oid, ...known };
}

/** The certificate's outer signatureAlgorithm. */
export function signatureAlgorithm(der: Buffer): { name: string; hash: string | null } {
  try {
    const cert = readTlv(der, 0);
    const [, algId] = children(der, cert);
    if (!algId) return { name: 'unknown', hash: null };
    const { name, hash } = algorithmOf(der, algId);
    return { name, hash };
  } catch {
    return { name: 'unknown', hash: null };
  }
}

/** tbsCertificate fields used to build an OCSP CertID for certificates issued by this one. */
function tbsFields(der: Buffer): { serial: Tlv; issuer: Tlv; subject: Tlv; spki: Tlv } {
  const cert = readTlv(der, 0);
  const tbs = children(der, cert)[0]!;
  const f = children(der, tbs);
  const i = f[0]?.tag === 0xa0 ? 1 : 0;
  return { serial: f[i]!, issuer: f[i + 2]!, subject: f[i + 4]!, spki: f[i + 5]! };
}

function encodeLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function encode(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), encodeLength(body.length), body]);
}

/** DER-encoded OCSPRequest (RFC 6960) for `leafDer` issued by `issuerDer`, SHA-1 CertID like browsers send. */
export function buildOcspRequest(leafDer: Buffer, issuerDer: Buffer): Buffer {
  const leaf = tbsFields(leafDer);
  const issuer = tbsFields(issuerDer);
  const nameHash = crypto.createHash('sha1').update(issuerDer.subarray(issuer.subject.offset, issuer.subject.end)).digest();
  const [, bitString] = children(issuerDer, issuer.spki);
  // BIT STRING value: first byte is the unused-bits count.
  const keyHash = crypto.createHash('sha1').update(issuerDer.subarray(bitString!.start + 1, bitString!.end)).digest();
  const sha1AlgId = encode(0x30, encode(0x06, Buffer.from([0x2b, 0x0e, 0x03, 0x02, 0x1a])), Buffer.from([0x05, 0x00]));
  const certId = encode(0x30, sha1AlgId, encode(0x04, nameHash), encode(0x04, keyHash), leafDer.subarray(leaf.serial.offset, leaf.serial.end));
  const request = encode(0x30, certId);
  const tbsRequest = encode(0x30, encode(0x30, request));
  return encode(0x30, tbsRequest);
}

const CRL_REASONS: Record<number, string> = {
  0: 'unspecified',
  1: 'keyCompromise',
  2: 'cACompromise',
  3: 'affiliationChanged',
  4: 'superseded',
  5: 'cessationOfOperation',
  6: 'certificateHold',
  8: 'removeFromCRL',
  9: 'privilegeWithdrawn',
  10: 'aACompromise',
};

function generalizedTime(buf: Buffer, t: Tlv): number | null {
  const s = buf.toString('latin1', t.start, t.end);
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z$/.exec(s);
  if (!m) return null;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

/** X.509 Time: UTCTime (two-digit year, RFC 5280 window 1950–2049) or GeneralizedTime. */
function x509Time(buf: Buffer, t: Tlv): number | null {
  if (t.tag === 0x18) return generalizedTime(buf, t);
  if (t.tag !== 0x17) return null;
  const m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(buf.toString('latin1', t.start, t.end));
  if (!m) return null;
  const yy = +m[1]!;
  return Date.UTC(yy < 50 ? 2000 + yy : 1900 + yy, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

function intHex(buf: Buffer, t: Tlv): string {
  return buf.toString('hex', t.start, t.end).replace(/^0+(?=.)/, '').toLowerCase();
}

export interface OcspParsed {
  /** OCSPResponseStatus: 0 successful, 1 malformedRequest, 2 internalError, 3 tryLater, 5 sigRequired, 6 unauthorized. */
  responseStatus: number;
  status: 'good' | 'revoked' | 'unknown' | null;
  producedAt: number | null;
  thisUpdate: number | null;
  nextUpdate: number | null;
  revokedAt: number | null;
  revocationReason: string | null;
}

/** Parses an OCSPResponse and picks the SingleResponse for `serialHex` (or the first one). */
export function parseOcspResponse(der: Buffer, serialHex?: string | null): OcspParsed {
  const out: OcspParsed = { responseStatus: -1, status: null, producedAt: null, thisUpdate: null, nextUpdate: null, revokedAt: null, revocationReason: null };
  const top = readTlv(der, 0);
  const [statusTlv, bytesWrap] = children(der, top);
  out.responseStatus = statusTlv ? der[statusTlv.start]! : -1;
  if (out.responseStatus !== 0 || !bytesWrap) return out;
  const responseBytes = children(der, bytesWrap)[0]!;
  const [, octet] = children(der, responseBytes);
  const basic = readTlv(der, octet!.start);
  const tbs = children(der, basic)[0]!;
  const fields = children(der, tbs);
  let i = fields[0]?.tag === 0xa0 ? 1 : 0;
  i++; // responderID
  const producedAt = fields[i++];
  if (producedAt) out.producedAt = generalizedTime(der, producedAt);
  const responses = fields[i];
  if (!responses) return out;
  const want = serialHex ? serialHex.replace(/^0+(?=.)/, '').toLowerCase() : null;
  const singles = children(der, responses);
  const pick =
    singles.find((s) => {
      const certId = children(der, s)[0]!;
      const serial = children(der, certId)[3];
      return !want || (serial ? intHex(der, serial) === want : false);
    }) ?? (want ? undefined : singles[0]);
  if (!pick) return out;
  const parts = children(der, pick);
  const certStatus = parts[1]!;
  if (certStatus.tag === 0x80) out.status = 'good';
  else if (certStatus.tag === 0xa1) {
    out.status = 'revoked';
    const [time, reason] = children(der, certStatus);
    if (time) out.revokedAt = generalizedTime(der, time);
    if (reason && reason.tag === 0xa0) {
      const e = children(der, reason)[0];
      if (e) out.revocationReason = CRL_REASONS[der[e.start]!] ?? `reason ${der[e.start]}`;
    }
  } else out.status = 'unknown';
  if (parts[2]) out.thisUpdate = generalizedTime(der, parts[2]);
  const next = parts.slice(3).find((p) => p.tag === 0xa0);
  if (next) {
    const gt = children(der, next)[0];
    if (gt) out.nextUpdate = generalizedTime(der, gt);
  }
  return out;
}

/**
 * Certificates from the server's plaintext TLS 1.2 handshake flight, in the order sent. Reads
 * handshake records until the first non-handshake record (ChangeCipherSpec, alert, data).
 */
export function certificatesFromHandshake(serverBytes: Buffer): Buffer[] | null {
  const hs: Buffer[] = [];
  let p = 0;
  while (p + 5 <= serverBytes.length) {
    const type = serverBytes[p]!;
    const len = serverBytes.readUInt16BE(p + 3);
    if (type !== 22 || p + 5 + len > serverBytes.length) break;
    hs.push(serverBytes.subarray(p + 5, p + 5 + len));
    p += 5 + len;
  }
  const stream = Buffer.concat(hs);
  let q = 0;
  while (q + 4 <= stream.length) {
    const msgType = stream[q]!;
    const len = stream.readUIntBE(q + 1, 3);
    if (q + 4 + len > stream.length) return null;
    if (msgType === 11) {
      const body = stream.subarray(q + 4, q + 4 + len);
      const listLen = body.readUIntBE(0, 3);
      const certs: Buffer[] = [];
      let r = 3;
      while (r + 3 <= Math.min(body.length, 3 + listLen)) {
        const cl = body.readUIntBE(r, 3);
        certs.push(Buffer.from(body.subarray(r + 3, r + 3 + cl)));
        r += 3 + cl;
      }
      return certs;
    }
    q += 4 + len;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Extensions, CRLs and PKCS#7

/** The value (inner OCTET STRING contents) of a certificate extension, null when absent. */
export function certExtension(der: Buffer, oid: string): Buffer | null {
  const cert = readTlv(der, 0);
  const tbs = children(der, cert)[0];
  const wrap = tbs && children(der, tbs).find((c) => c.tag === 0xa3);
  const list = wrap && children(der, wrap)[0];
  if (!list) return null;
  for (const ext of children(der, list)) {
    const parts = children(der, ext);
    if (parts[0]?.tag === 0x06 && decodeOid(der, parts[0]) === oid) {
      const value = parts[parts.length - 1]!;
      return value.tag === 0x04 ? der.subarray(value.start, value.end) : null;
    }
  }
  return null;
}

/** URIs from the CRL Distribution Points extension (2.5.29.31): fullName entries only. */
export function crlDistributionPoints(der: Buffer): string[] {
  try {
    const v = certExtension(der, '2.5.29.31');
    if (!v) return [];
    const urls: string[] = [];
    for (const dp of children(v, readTlv(v, 0))) {
      const name = children(v, dp).find((c) => c.tag === 0xa0);
      const full = name && children(v, name).find((c) => c.tag === 0xa0);
      if (!full) continue;
      for (const g of children(v, full)) if (g.tag === 0x86) urls.push(v.toString('latin1', g.start, g.end));
    }
    return urls;
  } catch {
    return [];
  }
}

/** The issuer Name (DER) of a certificate. */
export function issuerNameDer(certDer: Buffer): Buffer {
  const f = tbsFields(certDer);
  return certDer.subarray(f.issuer.offset, f.issuer.end);
}

/** A parsed CertificateList (RFC 5280 §5). Revoked entries are scanned lazily: CRLs can be large. */
export interface ParsedCrl {
  der: Buffer;
  issuer: Buffer;
  thisUpdate: number | null;
  nextUpdate: number | null;
  /** The revokedCertificates SEQUENCE, null when nothing is revoked. */
  revoked: Tlv | null;
  tbs: Buffer;
  algorithm: { oid: string; name: string; hash: string | null };
  signature: Buffer;
}

export function parseCrl(der: Buffer): ParsedCrl {
  const list = readTlv(der, 0);
  if (list.tag !== 0x30) throw new Error('CRL: not a SEQUENCE');
  const [tbs, alg, sig] = children(der, list);
  if (!tbs || tbs.tag !== 0x30 || !alg || !sig || sig.tag !== 0x03) throw new Error('CRL: malformed');
  const f = children(der, tbs);
  let i = f[0]?.tag === 0x02 ? 1 : 0;
  i++; // signature AlgorithmIdentifier
  const issuer = f[i++];
  const thisUpdate = f[i++];
  if (!issuer || issuer.tag !== 0x30 || !thisUpdate) throw new Error('CRL: malformed');
  let nextUpdate: number | null = null;
  if (f[i] && (f[i]!.tag === 0x17 || f[i]!.tag === 0x18)) nextUpdate = x509Time(der, f[i++]!);
  const revoked = f[i]?.tag === 0x30 ? f[i]! : null;
  return {
    der,
    issuer: der.subarray(issuer.offset, issuer.end),
    thisUpdate: x509Time(der, thisUpdate),
    nextUpdate,
    revoked,
    tbs: der.subarray(tbs.offset, tbs.end),
    algorithm: algorithmOf(der, alg),
    signature: der.subarray(sig.start + 1, sig.end),
  };
}

const minimalInt = (b: Buffer): Buffer => {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  return b.subarray(i);
};

/** Looks `serialHex` up in the CRL's revoked entries. */
export function crlEntry(crl: ParsedCrl, serialHex: string): { revokedAt: number | null; reason: string | null } | null {
  if (!crl.revoked) return null;
  const hex = serialHex.toLowerCase().replace(/[^0-9a-f]/g, '');
  const want = minimalInt(Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex'));
  const der = crl.der;
  let p = crl.revoked.start;
  while (p < crl.revoked.end) {
    const entry = readTlv(der, p);
    p = entry.end;
    const serial = readTlv(der, entry.start);
    if (serial.tag !== 0x02 || !minimalInt(der.subarray(serial.start, serial.end)).equals(want)) continue;
    const [, date, exts] = children(der, entry);
    let reason: string | null = null;
    if (exts && exts.tag === 0x30) {
      for (const ext of children(der, exts)) {
        const parts = children(der, ext);
        if (parts[0]?.tag !== 0x06 || decodeOid(der, parts[0]) !== '2.5.29.21') continue;
        const value = parts[parts.length - 1]!;
        const e = readTlv(der, value.start);
        if (e.tag === 0x0a) reason = CRL_REASONS[der[e.start]!] ?? `reason ${der[e.start]}`;
      }
    }
    return { revokedAt: date ? x509Time(der, date) : null, reason };
  }
  return null;
}

/** Verifies the CRL signature with the issuer's public key; null when the algorithm is unsupported. */
export function verifyCrlSignature(crl: ParsedCrl, key: crypto.KeyObject): boolean | null {
  const { oid, hash } = crl.algorithm;
  try {
    if (hash === 'intrinsic') return crypto.verify(null, crl.tbs, key, crl.signature);
    if (!hash || hash === 'unknown' || hash === 'md5') return null;
    if (oid === '1.2.840.113549.1.1.10') {
      return crypto.verify(hash, crl.tbs, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO }, crl.signature);
    }
    return crypto.verify(hash, crl.tbs, key, crl.signature);
  } catch {
    return false;
  }
}

/** Certificates (DER) in a PKCS#7 SignedData bundle (.p7c), as served by some AIA URLs. */
export function certificatesFromPkcs7(der: Buffer): Buffer[] {
  const info = readTlv(der, 0);
  const [type, content] = children(der, info);
  if (!type || type.tag !== 0x06 || decodeOid(der, type) !== '1.2.840.113549.1.7.2' || !content || content.tag !== 0xa0) return [];
  const signed = children(der, content)[0];
  const certs = signed && children(der, signed).find((c) => c.tag === 0xa0);
  if (!certs) return [];
  return children(der, certs)
    .filter((c) => c.tag === 0x30)
    .map((c) => Buffer.from(der.subarray(c.offset, c.end)));
}
