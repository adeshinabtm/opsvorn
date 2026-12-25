// TLS endpoint scanner: one full handshake (certificate chain, trust, hostname, OCSP stapling,
// negotiated protocol/cipher), a plaintext TLS 1.2 handshake to see the chain exactly as sent,
// protocol-version and cipher-category probes, HSTS for HTTPS endpoints, AIA chain repair when the
// server leaves out its intermediate, and an OCSP lookup (then the CRL) when nothing was stapled.
// STARTTLS endpoints (SMTP, IMAP, POP3, FTP, LDAP, XMPP, PostgreSQL, MySQL) negotiate the upgrade
// on every connection first. Uses node:tls only; weak configurations are still observed
// (SECLEVEL=0) so they can be graded instead of failing the scan.

import { X509Certificate } from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import {
  isIpAddress,
  isStartTlsKind,
  registrableDomain,
  type AiaInfo,
  type CertEndpointKind,
  type CertScanResult,
  type CertificateInfo,
  type ChainIssue,
  type CipherSupport,
  type CrlInfo,
  type HstsInfo,
  type OcspInfo,
  type StartTlsKind,
  type TlsVersion,
} from '../../shared/certs';
import {
  buildOcspRequest,
  certificatesFromHandshake,
  certificatesFromPkcs7,
  crlDistributionPoints,
  crlEntry,
  issuerNameDer,
  parseCrl,
  parseOcspResponse,
  signatureAlgorithm,
  verifyCrlSignature,
  type ParsedCrl,
} from './der';
import { gradeScan } from './grade';
import { openStartTls } from './starttls';

export interface ScanTarget {
  host: string;
  port: number;
  /** SNI override ('' or null = host). */
  servername?: string | null;
  /** Connect here instead of resolving host. */
  address?: string | null;
  /** Connect to this port instead of `port` (a port-forward, a load balancer listener). */
  connectPort?: number | null;
  kind: CertEndpointKind;
}

export interface ScanOptions {
  timeoutMs: number;
  /** Extra trusted roots (PEM strings) on top of the system store. */
  extraCa?: string[];
  /** Clock for grading (expiry). Defaults to Date.now(). */
  now?: number;
  /** Fetch OCSP status from the responder when the server does not staple. Default true. */
  ocspFetch?: boolean;
  /** Download a missing intermediate from the leaf's AIA "CA Issuers" URL. Default true. */
  aiaFetch?: boolean;
  /** Check the CA's CRL when OCSP gives no answer. Default true. */
  crlFetch?: boolean;
}

const OBSERVE_CIPHERS = `${tls.DEFAULT_CIPHERS}:@SECLEVEL=0`;
const LEGACY_CIPHERS = 'ALL:@SECLEVEL=0';

interface HandshakeOk {
  ok: true;
  socket: tls.TLSSocket;
  ocsp: Buffer | null;
}
interface HandshakeFail {
  ok: false;
  code: string;
  message: string;
}

/** Turns "4028…:error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version:../deps/…" into the useful part. */
export function cleanTlsError(err: unknown, timeoutMs?: number): { code: string; message: string } {
  const e = err as NodeJS.ErrnoException & { reason?: string };
  const code = e?.code ?? 'ERROR';
  const raw = String(e?.message ?? err);
  // A STARTTLS refusal already explains itself (and may quote a server reply that says "timeout").
  if (code === 'ESTARTTLS') return { code, message: raw.slice(0, 300) };
  if (code === 'ETIMEOUT' || /timed? ?out/i.test(raw)) return { code: 'ETIMEDOUT', message: `Timed out${timeoutMs ? ` after ${Math.round(timeoutMs / 1000)}s` : ''}` };
  if (code === 'ECONNREFUSED') return { code, message: 'Connection refused' };
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return { code, message: `DNS lookup failed (${code})` };
  if (code === 'ECONNRESET') return { code, message: 'Connection reset during the TLS handshake' };
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return { code, message: 'Host unreachable' };
  if (code === 'ERR_SSL_WRONG_VERSION_NUMBER' || code === 'ERR_SSL_PACKET_LENGTH_TOO_LONG')
    return { code, message: 'Not a TLS endpoint (the server did not answer with TLS). If it upgrades with STARTTLS (mail, LDAP, XMPP, databases), choose that endpoint type' };
  const ssl = /SSL routines:[^:]*:([^:]+)/.exec(raw);
  if (ssl) return { code, message: `TLS handshake failed: ${ssl[1]}` };
  return { code, message: raw.split('\n')[0]!.slice(0, 300) };
}

// requestOCSP is a TLSSocket option that tls.connect forwards; @types/node omits it from ConnectionOptions.
type HandshakeOptions = tls.ConnectionOptions & { requestOCSP?: boolean };

function startTlsTarget(target: ScanTarget & { kind: StartTlsKind }) {
  return { connectHost: target.address || target.host, port: target.connectPort || target.port, kind: target.kind, domain: sniFor(target) ?? target.host };
}

const isStartTls = (target: ScanTarget): target is ScanTarget & { kind: StartTlsKind } => isStartTlsKind(target.kind);

/** A TLS handshake; STARTTLS endpoints negotiate the upgrade first unless a socket is given. */
async function handshake(target: ScanTarget, opts: HandshakeOptions, timeoutMs: number, socket?: Duplex): Promise<HandshakeOk | HandshakeFail> {
  if (socket || !isStartTls(target)) return tlsHandshake(target, opts, timeoutMs, socket);
  const started = Date.now();
  let raw: net.Socket;
  try {
    raw = await openStartTls(startTlsTarget(target), timeoutMs);
  } catch (err) {
    return { ok: false, ...cleanTlsError(err, timeoutMs) };
  }
  const r = await tlsHandshake(target, opts, Math.max(1000, timeoutMs - (Date.now() - started)), raw);
  if (r.ok) r.socket.once('close', () => raw.destroy());
  else raw.destroy();
  return r;
}

function tlsHandshake(target: ScanTarget, opts: HandshakeOptions, timeoutMs: number, socket?: Duplex): Promise<HandshakeOk | HandshakeFail> {
  return new Promise((resolve) => {
    let ocsp: Buffer | null = null;
    let done = false;
    const sni = sniFor(target);
    let s: tls.TLSSocket;
    try {
      s = tls.connect({
        host: target.address || target.host,
        port: target.connectPort || target.port,
        ...(sni ? { servername: sni } : {}),
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
        ...(socket ? { socket } : {}),
        ...opts,
      });
    } catch (err) {
      resolve({ ok: false, ...cleanTlsError(err) });
      return;
    }
    const finish = (r: HandshakeOk | HandshakeFail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!r.ok) s.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, code: 'ETIMEDOUT', message: `Timed out after ${Math.round(timeoutMs / 1000)}s` }), timeoutMs);
    s.on('OCSPResponse', (r: Buffer) => (ocsp = r));
    s.once('secureConnect', () => finish({ ok: true, socket: s, ocsp }));
    s.on('error', (err) => finish({ ok: false, ...cleanTlsError(err, timeoutMs) }));
    s.once('close', () => finish({ ok: false, code: 'ECONNRESET', message: 'Connection closed during the TLS handshake' }));
  });
}

function sniFor(target: ScanTarget): string | undefined {
  const name = target.servername || target.host;
  return name && !isIpAddress(name) ? name : undefined;
}

function close(s: tls.TLSSocket) {
  s.removeAllListeners('error');
  s.on('error', () => undefined);
  s.destroy();
}

/** Does the server complete a handshake with these settings? null when unknown (network error/timeout). */
async function probe(target: ScanTarget, opts: tls.ConnectionOptions, timeoutMs: number): Promise<{ accepted: boolean | null }> {
  try {
    tls.createSecureContext({ ciphers: opts.ciphers });
  } catch {
    return { accepted: false };
  }
  const r = await handshake(target, opts, timeoutMs);
  if (r.ok) {
    close(r.socket);
    return { accepted: true };
  }
  // ESTARTTLS: the server refused the upgrade this time (busy, rate-limited), so the answer is unknown.
  if (['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ESTARTTLS'].includes(r.code)) return { accepted: null };
  return { accepted: false };
}

/** TLS 1.2 handshake through a byte tap: returns the certificates in the order the server sent them. */
async function sentChainProbe(target: ScanTarget, timeoutMs: number): Promise<{ accepted: boolean | null; certs: Buffer[] | null }> {
  const started = Date.now();
  let raw: net.Socket;
  if (isStartTls(target)) {
    try {
      raw = await openStartTls(startTlsTarget(target), timeoutMs);
    } catch {
      return { accepted: null, certs: null };
    }
    timeoutMs = Math.max(1000, timeoutMs - (Date.now() - started));
  } else {
    raw = net.connect({ host: target.address || target.host, port: target.connectPort || target.port });
    const ok = await new Promise<boolean | null>((resolve) => {
      const t = setTimeout(() => resolve(null), timeoutMs);
      raw.once('connect', () => {
        clearTimeout(t);
        resolve(true);
      });
      raw.once('error', () => {
        clearTimeout(t);
        resolve(null);
      });
    });
    if (!ok) {
      raw.destroy();
      return { accepted: null, certs: null };
    }
  }
  const received: Buffer[] = [];
  let size = 0;
  const tap = new Duplex({
    read() {
      raw.resume();
    },
    write(chunk, _enc, cb) {
      raw.write(chunk, cb);
    },
    final(cb) {
      raw.end();
      cb();
    },
    destroy(err, cb) {
      raw.destroy();
      cb(err);
    },
  });
  raw.on('data', (d: Buffer) => {
    if (size < 256 * 1024) {
      received.push(d);
      size += d.length;
    }
    if (!tap.push(d)) raw.pause();
  });
  raw.on('end', () => tap.push(null));
  raw.on('error', (err) => tap.destroy(err));
  const r = await handshake(target, { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: LEGACY_CIPHERS }, timeoutMs, tap);
  if (r.ok) close(r.socket);
  raw.destroy();
  const certs = certificatesFromHandshake(Buffer.concat(received));
  return { accepted: r.ok ? true : r.code === 'ETIMEDOUT' ? null : false, certs: r.ok ? certs : null };
}

// ---------------------------------------------------------------------------------------------
// Certificate details

function dnPart(dn: string, key: string): string | null {
  for (const line of dn.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0 && line.slice(0, i) === key) return line.slice(i + 1);
  }
  return null;
}

function parseX509Date(s: string): number {
  const t = Date.parse(s);
  if (Number.isFinite(t)) return t;
  const m = /^(\w{3})\s+(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})/.exec(s);
  if (!m) return 0;
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[1]!);
  return Date.UTC(+m[6]!, month, +m[2]!, +m[3]!, +m[4]!, +m[5]!);
}

export function normalizeSerial(s: string): string {
  return s.toLowerCase().replace(/[^0-9a-f]/g, '').replace(/^0+(?=.)/, '');
}

const CURVES: Record<string, { name: string; bits: number }> = {
  prime256v1: { name: 'P-256', bits: 256 },
  secp256r1: { name: 'P-256', bits: 256 },
  secp384r1: { name: 'P-384', bits: 384 },
  secp521r1: { name: 'P-521', bits: 521 },
  secp256k1: { name: 'secp256k1', bits: 256 },
};

function infoAccessUris(x: X509Certificate, label: 'OCSP' | 'CA Issuers'): string[] {
  return (x.infoAccess ?? '')
    .split('\n')
    .filter((l) => l.startsWith(`${label} - URI:`))
    .map((l) => l.slice(`${label} - URI:`.length).trim());
}

export function certificateInfo(x: X509Certificate): CertificateInfo {
  const subject = x.subject;
  const issuer = x.issuer;
  const key = x.publicKey;
  const type = key.asymmetricKeyType ?? 'unknown';
  const details = (key.asymmetricKeyDetails ?? {}) as { modulusLength?: number; namedCurve?: string };
  const curve = details.namedCurve ? (CURVES[details.namedCurve] ?? { name: details.namedCurve, bits: 0 }) : null;
  const keyType = type === 'rsa' || type === 'rsa-pss' ? 'RSA' : type === 'ec' ? 'EC' : type === 'ed25519' ? 'Ed25519' : type === 'ed448' ? 'Ed448' : type === 'dsa' ? 'DSA' : type;
  const keyBits = details.modulusLength ?? (curve?.bits || null) ?? (type === 'ed25519' ? 256 : type === 'ed448' ? 448 : null);
  const sig = signatureAlgorithm(x.raw);
  let selfSigned = false;
  if (subject === issuer) {
    try {
      selfSigned = x.verify(key);
    } catch {
      selfSigned = false;
    }
  }
  return {
    subject: subject.split('\n').join(', '),
    commonName: dnPart(subject, 'CN'),
    organization: dnPart(subject, 'O'),
    issuer: issuer.split('\n').join(', '),
    issuerCommonName: dnPart(issuer, 'CN'),
    issuerOrganization: dnPart(issuer, 'O'),
    serial: normalizeSerial(x.serialNumber),
    notBefore: parseX509Date(x.validFrom),
    notAfter: parseX509Date(x.validTo),
    fingerprint256: x.fingerprint256,
    sans: (x.subjectAltName ?? '')
      .split(/,\s*/)
      .map((s) => s.replace(/^(DNS|IP Address):/, '').trim())
      .filter(Boolean),
    keyType,
    keyBits: keyBits ?? null,
    keyCurve: curve?.name ?? null,
    signatureAlgorithm: sig.name,
    signatureHash: sig.hash,
    isCA: x.ca,
    selfSigned,
    ocspUrls: infoAccessUris(x, 'OCSP'),
    caIssuerUrls: infoAccessUris(x, 'CA Issuers'),
    crlUrls: crlDistributionPoints(x.raw),
    pem: x.toString(),
  };
}

/** The verifier's chain, leaf first (Node completes it with the trust-store root when trusted). */
function peerChain(s: tls.TLSSocket): X509Certificate[] {
  const out: X509Certificate[] = [];
  const seen = new Set<string>();
  let c: tls.DetailedPeerCertificate | undefined = s.getPeerCertificate(true);
  while (c && c.raw && !seen.has(c.fingerprint256)) {
    seen.add(c.fingerprint256);
    try {
      out.push(new X509Certificate(c.raw));
    } catch {
      break;
    }
    c = c.issuerCertificate;
  }
  return out;
}

function issued(child: X509Certificate, parent: X509Certificate): boolean {
  try {
    return child.checkIssued(parent) && child.verify(parent.publicKey);
  } catch {
    return false;
  }
}

/** Chain problems visible in the as-sent order. */
export function analyzeSentChain(sent: X509Certificate[]): ChainIssue[] {
  const issues: ChainIssue[] = [];
  if (sent.length <= 1) return issues;
  const path: number[] = [0];
  for (;;) {
    const cur = sent[path[path.length - 1]!]!;
    if (cur.subject === cur.issuer && issued(cur, cur)) break;
    const next = sent.findIndex((c, i) => !path.includes(i) && issued(cur, c));
    if (next < 0) break;
    path.push(next);
  }
  const last = sent[path[path.length - 1]!]!;
  if (path.length > 1 && last.subject === last.issuer && issued(last, last)) issues.push('root_sent');
  if (path.some((p, i) => p !== i)) issues.push('misordered');
  if (path.length < sent.length) issues.push('extraneous');
  return issues;
}

// ---------------------------------------------------------------------------------------------
// HSTS & OCSP

export function parseHsts(header: string | null, host: string, httpStatus: number | null, error: string | null = null): HstsInfo {
  const info: HstsInfo = { header, maxAge: null, includeSubDomains: false, preload: false, preloadReady: false, httpStatus, error };
  if (!header) return info;
  for (const part of header.split(';')) {
    const [k, v] = part.trim().split('=');
    const key = (k ?? '').trim().toLowerCase();
    if (key === 'max-age') {
      const n = Number((v ?? '').trim().replace(/^"|"$/g, ''));
      if (Number.isFinite(n)) info.maxAge = n;
    } else if (key === 'includesubdomains') info.includeSubDomains = true;
    else if (key === 'preload') info.preload = true;
  }
  const apex = registrableDomain(host) === host.toLowerCase().replace(/\.$/, '');
  info.preloadReady = apex && (info.maxAge ?? 0) >= 31_536_000 && info.includeSubDomains && info.preload;
  return info;
}

function fetchHsts(target: ScanTarget, timeoutMs: number): Promise<HstsInfo> {
  const sni = sniFor(target);
  const hostHeader = target.port === 443 ? target.host : `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`;
  return new Promise((resolve) => {
    let done = false;
    const finish = (h: HstsInfo) => {
      if (done) return;
      done = true;
      resolve(h);
    };
    const req = https.request(
      {
        host: target.address || target.host,
        port: target.connectPort || target.port,
        method: 'GET',
        path: '/',
        ...(sni ? { servername: sni } : {}),
        headers: { host: hostHeader, 'user-agent': 'Opsvorn-Certificates/1.0', accept: '*/*' },
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
        ciphers: OBSERVE_CIPHERS,
        minVersion: 'TLSv1',
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const h = res.headers['strict-transport-security'];
        finish(parseHsts(Array.isArray(h) ? (h[0] ?? null) : (h ?? null), target.host, res.statusCode ?? null));
        res.destroy();
      },
    );
    req.on('timeout', () => {
      finish(parseHsts(null, target.host, null, `Timed out after ${Math.round(timeoutMs / 1000)}s`));
      req.destroy();
    });
    req.on('error', (err) => finish(parseHsts(null, target.host, null, cleanTlsError(err).message)));
    req.end();
  });
}

const OCSP_RESPONSE_STATUS: Record<number, string> = { 1: 'malformedRequest', 2: 'internalError', 3: 'tryLater', 5: 'sigRequired', 6: 'unauthorized' };

function ocspFromDer(der: Buffer, serial: string, stapled: boolean): OcspInfo {
  try {
    const p = parseOcspResponse(der, serial);
    const error = p.responseStatus !== 0 ? `the OCSP responder answered “${OCSP_RESPONSE_STATUS[p.responseStatus] ?? p.responseStatus}”` : p.status === null ? 'the OCSP response does not cover this certificate' : null;
    return { stapled, status: p.status, producedAt: p.producedAt, nextUpdate: p.nextUpdate, revokedAt: p.revokedAt, revocationReason: p.revocationReason, error };
  } catch {
    return { stapled, status: null, producedAt: null, nextUpdate: null, revokedAt: null, revocationReason: null, error: 'unparsable OCSP response' };
  }
}

/** POSTs an OCSP request to the leaf's responder (plain HTTP, as RFC 6960 responders expect). */
function fetchOcsp(url: string, request: Buffer, timeoutMs: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return resolve(null);
    }
    const mod = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
    if (!mod || forbiddenHost(u)) return resolve(null);
    const req = mod.request(
      u,
      { method: 'POST', headers: { 'content-type': 'application/ocsp-request', 'content-length': request.length, 'user-agent': 'Opsvorn-Certificates/1.0' }, timeout: timeoutMs, lookup: guardedLookup },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (d: Buffer) => {
          size += d.length;
          if (size > 64 * 1024) req.destroy();
          else chunks.push(d);
        });
        res.on('end', () => resolve(res.statusCode === 200 ? Buffer.concat(chunks) : null));
        res.on('error', () => resolve(null));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.end(request);
  });
}

// ---------------------------------------------------------------------------------------------
// Downloads named by the certificate: AIA issuers and CRLs

/**
 * Link-local and cloud metadata addresses. URLs inside a scanned server's certificate are
 * attacker-chosen, so they must not steer Opsvorn to the instance metadata service. Private ranges
 * stay allowed: internal CAs publish their CRLs and issuers on internal hosts.
 */
function forbiddenAddress(ip: string): boolean {
  const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.\d+\.\d+$/i.exec(ip);
  if (v4) return (v4[1] === '169' && v4[2] === '254') || v4[1] === '0';
  const v6 = ip.toLowerCase();
  return /^fe[89ab]/.test(v6) || v6 === 'fd00:ec2::254' || v6 === '::';
}

function forbiddenHost(u: URL): boolean {
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return net.isIP(host) ? forbiddenAddress(host) : /^metadata(\.google\.internal)?\.?$/i.test(host);
}

/** dns.lookup that refuses names resolving to a forbidden address (checked at connect time). */
function guardedLookup(hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses: dns.LookupAddress[]) => {
    if (err) return callback(err, '');
    if (addresses.some((a) => forbiddenAddress(a.address))) return callback(Object.assign(new Error(`${hostname} resolves to a link-local address`), { code: 'EFORBIDDEN' }), '');
    if (options.all) return callback(null, addresses);
    const first = addresses[0];
    if (!first) return callback(Object.assign(new Error(`${hostname} has no address`), { code: 'ENOTFOUND' }), '');
    callback(null, first.address, first.family);
  });
}

const isHttpUrl = (u: string) => /^https?:\/\//i.test(u);
const sizeLabel = (n: number) => (n >= 1024 * 1024 ? `${Math.round(n / 1024 / 1024)} MB` : `${Math.round(n / 1024)} KB`);

type Download = { body: Buffer } | { error: string };

/** GETs a URL named by a certificate: http(s) only, size- and time-capped, up to 3 redirects. */
function download(url: string, timeoutMs: number, maxBytes: number): Promise<Download> {
  return new Promise((resolve) => {
    let settled = false;
    let current: http.ClientRequest | null = null;
    const done = (r: Download) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current?.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => done({ error: `timed out after ${Math.round(timeoutMs / 1000)}s` }), timeoutMs);
    const go = (target: string, redirects: number) => {
      let u: URL;
      try {
        u = new URL(target);
      } catch {
        return done({ error: 'invalid URL' });
      }
      const mod = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null;
      if (!mod) return done({ error: `unsupported URL scheme “${u.protocol.replace(/:$/, '')}”` });
      if (forbiddenHost(u)) return done({ error: 'link-local and metadata addresses are not fetched' });
      const req = mod.get(u, { headers: { 'user-agent': 'Opsvorn-Certificates/1.0' }, lookup: guardedLookup }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirects <= 0) return done({ error: 'too many redirects' });
          let next: string;
          try {
            next = new URL(res.headers.location, u).toString();
          } catch {
            return done({ error: 'invalid redirect' });
          }
          return go(next, redirects - 1);
        }
        if (status !== 200) {
          res.resume();
          return done({ error: `HTTP ${status}` });
        }
        if (Number(res.headers['content-length']) > maxBytes) return done({ error: `larger than ${sizeLabel(maxBytes)}` });
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (d: Buffer) => {
          size += d.length;
          if (size > maxBytes) done({ error: `larger than ${sizeLabel(maxBytes)}` });
          else chunks.push(d);
        });
        res.on('end', () => done({ body: Buffer.concat(chunks) }));
        res.on('error', (e) => done({ error: e.message }));
      });
      current = req;
      req.on('error', (e: NodeJS.ErrnoException) => {
        if (current !== req) return;
        done({ error: e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN' ? 'host not found' : e.code === 'ECONNREFUSED' ? 'connection refused' : e.message });
      });
    };
    go(url, 3);
  });
}

const pemBlocks = (body: Buffer) =>
  [...body.toString('latin1').matchAll(/-----BEGIN ([A-Z0-9 #]+)-----([\s\S]+?)-----END \1-----/g)].map((m) => ({ label: m[1]!, der: Buffer.from(m[2]!.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64') }));

const pkcs7Certs = (der: Buffer) => {
  try {
    return certificatesFromPkcs7(der);
  } catch {
    return [];
  }
};

/** Certificates in an AIA download: DER, PEM (certificates or PKCS#7) or a DER PKCS#7 bundle (.p7c). */
export function certificatesFromDownload(body: Buffer): X509Certificate[] {
  const out: X509Certificate[] = [];
  const add = (der: Buffer) => {
    try {
      out.push(new X509Certificate(der));
    } catch {
      // not a certificate
    }
  };
  if (body.includes('-----BEGIN ')) {
    for (const b of pemBlocks(body)) {
      if (b.label === 'CERTIFICATE') add(b.der);
      else if (b.label === 'PKCS7') pkcs7Certs(b.der).forEach(add);
    }
    return out;
  }
  add(body);
  if (!out.length) pkcs7Certs(body).forEach(add);
  return out;
}

/** The verifier gave up because an issuer is missing: the cases AIA can repair. */
const AIA_TRUST_ERRORS = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT']);
const MAX_AIA_DEPTH = 4;

const certName = (x: X509Certificate) => dnPart(x.subject, 'CN') ?? x.subject.split('\n').join(', ');

/** Trust anchors whose subject is `name`: the bundled root store plus the endpoint's extra CAs. */
function anchorsNamed(name: string, extraCa: string[]): X509Certificate[] {
  const found = [...(rootStore().bySubject.get(name) ?? [])];
  for (const pem of extraCa) {
    try {
      const x = new X509Certificate(pem);
      if (x.subject === name) found.push(x);
    } catch {
      // skip unparsable entries
    }
  }
  return found;
}

/**
 * Follows "CA Issuers" URLs from the top of the received chain until a trust anchor signs the
 * last certificate, as browsers do for servers that leave out their intermediate. Null when the
 * chain already reaches an anchor (the trust error has another cause).
 */
async function repairChain(chain: X509Certificate[], extraCa: string[], timeoutMs: number): Promise<{ info: AiaInfo; fetched: X509Certificate[] } | null> {
  let cur = chain[chain.length - 1]!;
  const fetched: X509Certificate[] = [];
  const info: AiaInfo = { url: '', fetched: [], completes: false, root: null, error: null };
  for (let depth = 0; ; depth++) {
    const anchor = anchorsNamed(cur.issuer, extraCa).find((a) => issued(cur, a));
    if (anchor) {
      if (depth === 0) return null;
      info.completes = true;
      info.root = certName(anchor);
      break;
    }
    if (depth >= MAX_AIA_DEPTH) {
      info.error = `no trusted root after ${MAX_AIA_DEPTH} downloaded certificates`;
      break;
    }
    if (cur.subject === cur.issuer && issued(cur, cur)) {
      info.error = `the chain ends at ${certName(cur)}, which is not a trusted root`;
      break;
    }
    const url = infoAccessUris(cur, 'CA Issuers').find(isHttpUrl);
    if (!url) {
      info.error = `${certName(cur)} has no AIA “CA Issuers” URL`;
      break;
    }
    if (depth === 0) info.url = url;
    const got = await download(url, timeoutMs, 256 * 1024);
    if ('error' in got) {
      info.error = `downloading ${url} failed: ${got.error}`;
      break;
    }
    const parent = certificatesFromDownload(got.body).find((c) => issued(cur, c));
    if (!parent) {
      info.error = `${url} did not return the issuer of ${certName(cur)}`;
      break;
    }
    fetched.push(parent);
    cur = parent;
  }
  info.fetched = fetched.map(certificateInfo);
  return { info, fetched };
}

interface CrlLoad {
  crl: ParsedCrl | null;
  error: string | null;
}

const CRL_MAX_BYTES = 16 * 1024 * 1024;
const CRL_CACHE_ENTRIES = 8;
const CRL_CACHE_BYTES = 48 * 1024 * 1024;
const CRL_TTL_MAX = 6 * 3600_000;
const CRL_TTL_MIN = 10 * 60_000;
const crlCache = new Map<string, CrlLoad & { expires: number; size: number }>();
const crlInflight = new Map<string, Promise<CrlLoad>>();
let crlCacheBytes = 0;

function dropCrl(url: string) {
  const old = crlCache.get(url);
  if (!old) return;
  crlCache.delete(url);
  crlCacheBytes -= old.size;
}

function storeCrl(url: string, load: CrlLoad, size: number) {
  const now = Date.now();
  const next = load.crl?.nextUpdate;
  const ttl = !load.crl ? CRL_TTL_MIN : next ? Math.min(Math.max(next - now, CRL_TTL_MIN), CRL_TTL_MAX) : CRL_TTL_MAX;
  dropCrl(url);
  crlCache.set(url, { ...load, expires: now + ttl, size });
  crlCacheBytes += size;
  // Map order is insertion order, and hits re-insert, so the first key is the least recently used.
  while (crlCache.size > CRL_CACHE_ENTRIES || crlCacheBytes > CRL_CACHE_BYTES) dropCrl(crlCache.keys().next().value!);
}

/** Forgets cached CRLs (tests). */
export function clearCrlCache() {
  crlCache.clear();
  crlCacheBytes = 0;
}

/** Downloads and parses a CRL; cached per URL until its next update (10 minutes to 6 hours). */
function loadCrl(url: string, timeoutMs: number): Promise<CrlLoad> {
  const hit = crlCache.get(url);
  if (hit && hit.expires > Date.now()) {
    crlCache.delete(url);
    crlCache.set(url, hit);
    return Promise.resolve(hit);
  }
  const pending = crlInflight.get(url);
  if (pending) return pending;
  const p = (async (): Promise<CrlLoad> => {
    const got = await download(url, timeoutMs, CRL_MAX_BYTES);
    if ('error' in got) {
      const failed = { crl: null, error: `downloading the CRL failed: ${got.error}` };
      storeCrl(url, failed, 0);
      return failed;
    }
    let load: CrlLoad;
    try {
      const pem = got.body.includes('-----BEGIN X509 CRL-----') ? pemBlocks(got.body).find((b) => b.label === 'X509 CRL') : undefined;
      load = { crl: parseCrl(pem ? pem.der : got.body), error: null };
    } catch {
      load = { crl: null, error: 'the CRL could not be parsed' };
    }
    storeCrl(url, load, load.crl ? got.body.length : 0);
    return load;
  })().finally(() => crlInflight.delete(url));
  crlInflight.set(url, p);
  return p;
}

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** Looks the leaf up in its CA's CRL; null when no distribution point is an http(s) URL. */
async function checkCrl(leaf: X509Certificate, issuer: X509Certificate | null, urls: string[], timeoutMs: number, now: number): Promise<CrlInfo | null> {
  const url = urls.find(isHttpUrl);
  if (!url) return null;
  const info: CrlInfo = { url, status: null, thisUpdate: null, nextUpdate: null, revokedAt: null, revocationReason: null, verified: false, error: null };
  const { crl, error } = await loadCrl(url, timeoutMs);
  if (!crl) return { ...info, error };
  info.thisUpdate = crl.thisUpdate;
  info.nextUpdate = crl.nextUpdate;
  if (!crl.issuer.equals(issuerNameDer(leaf.raw))) return { ...info, error: 'the CRL was published by a different CA (indirect CRLs are not supported)' };
  if (!issuer) return { ...info, error: 'the issuer certificate is missing, so the CRL signature could not be checked' };
  const verified = verifyCrlSignature(crl, issuer.publicKey);
  if (verified === null) return { ...info, error: `the CRL is signed with an unsupported algorithm (${crl.algorithm.name})` };
  if (!verified) return { ...info, error: 'the CRL signature does not match the issuer certificate' };
  info.verified = true;
  let entry: ReturnType<typeof crlEntry>;
  try {
    entry = crlEntry(crl, normalizeSerial(leaf.serialNumber));
  } catch {
    return { ...info, error: 'the CRL could not be parsed' };
  }
  info.status = entry ? 'revoked' : 'good';
  info.revokedAt = entry?.revokedAt ?? null;
  info.revocationReason = entry?.reason ?? null;
  if (crl.nextUpdate !== null && crl.nextUpdate < now) info.error = `the CRL is out of date: its next update was due ${utc(crl.nextUpdate)}`;
  return info;
}

/** Runs at most `max` tasks at a time; a finishing task hands its slot straight to the next. */
function limiter(max: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

// ---------------------------------------------------------------------------------------------
// Scan

const NO_PROTOCOLS = (): Record<TlsVersion, boolean | null> => ({ TLSv1: null, 'TLSv1.1': null, 'TLSv1.2': null, 'TLSv1.3': null });

function emptyResult(at: number, target: ScanTarget): CertScanResult {
  return {
    at,
    ok: false,
    error: null,
    durationMs: 0,
    address: null,
    servername: sniFor(target) ?? null,
    protocol: null,
    cipher: null,
    alpn: null,
    keyExchange: null,
    trusted: false,
    trustError: null,
    trustSource: null,
    hostnameMatch: false,
    hostnameError: null,
    chain: [],
    sentChain: null,
    chainIssues: [],
    protocols: NO_PROTOCOLS(),
    ciphers: { forwardSecrecy: null, rsaKeyExchange: null, cbc: null, anonymous: null },
    ocsp: { stapled: false, status: null, producedAt: null, nextUpdate: null, revokedAt: null, revocationReason: null, error: null },
    hsts: null,
    grade: null,
    score: null,
    gradeItems: [],
  };
}

let roots: { fingerprints: Set<string>; bySubject: Map<string, X509Certificate[]> } | null = null;

/** Node's bundled (Mozilla) root store, parsed once. */
function rootStore() {
  if (!roots) {
    roots = { fingerprints: new Set(), bySubject: new Map() };
    for (const pem of tls.rootCertificates) {
      try {
        const x = new X509Certificate(pem);
        roots.fingerprints.add(x.fingerprint256);
        roots.bySubject.set(x.subject, [...(roots.bySubject.get(x.subject) ?? []), x]);
      } catch {
        // skip unparsable entries
      }
    }
  }
  return roots;
}

/** SHA-256 fingerprints of the bundled root store. */
const publicRoots = () => rootStore().fingerprints;

/** Splits a PEM bundle into individual certificates (invalid blocks are dropped). */
export function splitPemBundle(pem: string): string[] {
  const out: string[] = [];
  for (const m of pem.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)) {
    try {
      new X509Certificate(m[0]);
      out.push(m[0]);
    } catch {
      // ignore
    }
  }
  return out;
}

export async function scanEndpoint(target: ScanTarget, options: ScanOptions): Promise<CertScanResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs;
  const extraCa = options.extraCa ?? [];
  const ca = extraCa.length ? [...tls.rootCertificates, ...extraCa] : undefined;
  const result = emptyResult(started, target);

  const main = await handshake(target, { minVersion: 'TLSv1', ciphers: OBSERVE_CIPHERS, requestOCSP: true, ALPNProtocols: ['h2', 'http/1.1'], ...(ca ? { ca } : {}) }, timeoutMs);
  if (!main.ok) {
    result.error = main.message;
    result.durationMs = Date.now() - started;
    return result;
  }
  const s = main.socket;
  result.address = s.remoteAddress ?? null;
  result.protocol = s.getProtocol() ?? null;
  const cipher = s.getCipher();
  result.cipher = cipher?.standardName || cipher?.name || null;
  result.alpn = typeof s.alpnProtocol === 'string' ? s.alpnProtocol : null;
  const eph = s.getEphemeralKeyInfo() as { type?: string; name?: string; size?: number } | null;
  result.keyExchange = eph && eph.type ? (eph.type === 'ECDH' ? (eph.name ?? 'ECDH') : `${eph.type} ${eph.size ?? ''}`.trim()) : null;
  result.trusted = s.authorized;
  result.trustError = s.authorized ? null : String(s.authorizationError ?? 'UNKNOWN');
  const chainX = peerChain(s);
  const peerObj = s.getPeerCertificate();
  close(s);
  if (!chainX.length) {
    result.error = 'The server did not present a certificate';
    result.durationMs = Date.now() - started;
    return result;
  }
  result.ok = true;
  result.chain = chainX.map(certificateInfo);
  const leaf = chainX[0]!;
  const checkName = target.servername || target.host;
  const identityErr = tls.checkServerIdentity(checkName, peerObj);
  result.hostnameMatch = !identityErr;
  result.hostnameError = identityErr ? identityErr.message.replace(/^Hostname\/IP does not match certificate's altnames: /, '') : null;
  if (main.ocsp) result.ocsp = ocspFromDer(main.ocsp, result.chain[0]!.serial, true);

  // Probes run in parallel: legacy protocol versions, the as-sent chain (TLS 1.2), cipher categories, HSTS.
  // Mail and database servers rate-limit connections, so STARTTLS endpoints get three at a time.
  const negotiated = result.protocol as TlsVersion | null;
  const slot = isStartTls(target) ? limiter(3) : <T>(fn: () => Promise<T>) => fn();
  const legacy = (v: TlsVersion) => slot(() => probe(target, { minVersion: v, maxVersion: v, ciphers: LEGACY_CIPHERS }, timeoutMs));
  const tls12 = (ciphers: string) => slot(() => probe(target, { minVersion: 'TLSv1', maxVersion: 'TLSv1.2', ciphers }, timeoutMs));
  const [p10, p11, sent, p13, fs, krsa, cbc, anon, hsts] = await Promise.all([
    legacy('TLSv1'),
    legacy('TLSv1.1'),
    slot(() => sentChainProbe(target, timeoutMs)),
    negotiated === 'TLSv1.3' ? Promise.resolve({ accepted: true }) : slot(() => probe(target, { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, timeoutMs)),
    tls12('ECDHE:DHE:!aNULL:!eNULL:@SECLEVEL=0'),
    tls12('kRSA:!aNULL:!eNULL:@SECLEVEL=0'),
    tls12('ALL:!AESGCM:!CHACHA20:!AESCCM:!ARIAGCM:!aNULL:!eNULL:@SECLEVEL=0'),
    tls12('aNULL:eNULL:@SECLEVEL=0'),
    target.kind === 'https' ? fetchHsts(target, timeoutMs) : Promise.resolve(null),
  ]);
  result.protocols = { TLSv1: p10.accepted, 'TLSv1.1': p11.accepted, 'TLSv1.2': sent.accepted, 'TLSv1.3': p13.accepted };
  if (negotiated && negotiated in result.protocols) result.protocols[negotiated] = true;
  const any12 = result.protocols.TLSv1 || result.protocols['TLSv1.1'] || result.protocols['TLSv1.2'];
  result.ciphers = {
    forwardSecrecy: any12 ? fs.accepted : result.protocols['TLSv1.3'] ? true : null,
    rsaKeyExchange: any12 ? krsa.accepted : false,
    cbc: any12 ? cbc.accepted : false,
    anonymous: any12 ? anon.accepted : false,
  };
  result.hsts = hsts;

  // Chain as sent and completeness.
  const issues = new Set<ChainIssue>();
  if (sent.certs?.length) {
    const sentX: X509Certificate[] = [];
    for (const der of sent.certs) {
      try {
        sentX.push(new X509Certificate(der));
      } catch {
        // unparsable certificate in the flight
      }
    }
    result.sentChain = sentX.map((c) => c.fingerprint256);
    for (const i of analyzeSentChain(sentX)) issues.add(i);
  }
  if (result.chain[0]!.selfSigned && chainX.length === 1) issues.add('self_signed');
  // The verifier could not find the leaf's issuer: the server did not send its intermediate.
  else if (result.trustError === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE') issues.add('incomplete');

  // A missing intermediate: download it from the AIA "CA Issuers" URL, as browsers do.
  let fetchedX: X509Certificate[] = [];
  const top = chainX[chainX.length - 1]!;
  if (
    options.aiaFetch !== false &&
    result.trustError !== null &&
    AIA_TRUST_ERRORS.has(result.trustError) &&
    !result.chain[chainX.length - 1]!.selfSigned &&
    infoAccessUris(top, 'CA Issuers').some(isHttpUrl)
  ) {
    const repaired = await repairChain(chainX, extraCa, Math.min(timeoutMs, 5000));
    if (repaired) {
      result.aia = repaired.info;
      fetchedX = repaired.fetched;
      if (repaired.info.completes) issues.add('incomplete');
    }
  }
  result.chainIssues = [...issues];
  if (result.trusted) {
    const root = chainX[chainX.length - 1]!;
    result.trustSource = publicRoots().has(root.fingerprint256) ? 'public' : 'internal';
  }

  // Revocation: fetch from the responder when nothing was stapled.
  const issuerX = chainX[1] ?? fetchedX[0] ?? null;
  if (!result.ocsp.stapled && options.ocspFetch !== false && result.chain[0]!.ocspUrls.length) {
    if (!issuerX) {
      result.ocsp.error = 'the issuer certificate is missing, so no OCSP request could be built';
    } else {
      try {
        const req = buildOcspRequest(leaf.raw, issuerX.raw);
        const der = await fetchOcsp(result.chain[0]!.ocspUrls[0]!, req, Math.min(timeoutMs, 5000));
        if (der) result.ocsp = ocspFromDer(der, result.chain[0]!.serial, false);
        else result.ocsp.error = 'OCSP responder unreachable';
      } catch {
        result.ocsp.error = 'OCSP request failed';
      }
    }
  }
  // Then the CRL: the only revocation source once a CA stops running OCSP (Let's Encrypt, 2025).
  const crlUrls = result.chain[0]!.crlUrls ?? [];
  if (options.crlFetch !== false && result.ocsp.status !== 'good' && result.ocsp.status !== 'revoked' && crlUrls.length && !result.chain[0]!.selfSigned) {
    const crl = await checkCrl(leaf, issuerX, crlUrls, Math.min(timeoutMs * 2, 10_000), options.now ?? Date.now());
    if (crl) result.crl = crl;
  }

  const graded = gradeScan(result, target.kind, options.now ?? Date.now());
  result.grade = graded.grade;
  result.score = graded.score;
  result.gradeItems = graded.items;
  result.durationMs = Date.now() - started;
  return result;
}
