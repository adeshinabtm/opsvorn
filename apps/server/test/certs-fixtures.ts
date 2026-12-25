// Helpers for the certificate tests: local TLS servers, fake RDAP and crt.sh services, and
// synthetic scan results.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import type { CertificateInfo, CertScanResult, GradeItem } from '../src/shared/certs';
import { DAY_MS } from '../src/shared/certs';
import type { MintedCert } from '../src/telemetry/certs/mint';

const DIR = new URL('./fixtures/certs/', import.meta.url);

/** A file from test/fixtures/certs (see generate.sh). */
export const fixture = (name: string): string => fs.readFileSync(new URL(name, DIR), 'utf8');
export const fixtureBytes = (name: string): Buffer => fs.readFileSync(new URL(name, DIR));

export interface TlsServerOptions {
  key: string;
  /** PEM chain as sent: leaf first. */
  cert: string;
  minVersion?: tls.SecureVersion;
  maxVersion?: tls.SecureVersion;
  ciphers?: string;
  /** Stapled OCSP response. */
  ocsp?: Buffer;
  /** Strict-Transport-Security header for the HTTP answer. */
  hsts?: string;
}

export interface FakeTlsServer {
  port: number;
  /** Serves a different certificate from now on (a renewal or a misconfiguration). */
  serve(opts: Pick<TlsServerOptions, 'key' | 'cert'>): void;
  close(): Promise<void>;
}

/** A TLS server on 127.0.0.1 that answers every request with a tiny HTTP response. */
export function tlsServer(opts: TlsServerOptions): Promise<FakeTlsServer> {
  return new Promise((resolve) => {
    const sockets = new Set<tls.TLSSocket>();
    const server = tls.createServer(
      { key: opts.key, cert: opts.cert, ...(opts.minVersion ? { minVersion: opts.minVersion } : {}), ...(opts.maxVersion ? { maxVersion: opts.maxVersion } : {}), ...(opts.ciphers ? { ciphers: opts.ciphers } : {}) },
      (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
        sock.on('error', () => {});
        sock.once('data', () =>
          sock.end(`HTTP/1.1 200 OK\r\n${opts.hsts ? `Strict-Transport-Security: ${opts.hsts}\r\n` : ''}Content-Length: 2\r\nConnection: close\r\n\r\nok`),
        );
      },
    );
    server.on('tlsClientError', () => {});
    if (opts.ocsp) server.on('OCSPRequest', (_c: Buffer, _i: Buffer, cb: (err: null, res: Buffer) => void) => cb(null, opts.ocsp!));
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        serve: (next) => server.setSecureContext({ key: next.key, cert: next.cert, ...(opts.ciphers ? { ciphers: opts.ciphers } : {}) }),
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      }),
    );
  });
}

/** Leaf plus issuing chain in PEM, as a server sends it. */
export const chainOf = (...certs: Array<MintedCert | string>): string => certs.map((c) => (typeof c === 'string' ? c : c.cert)).join('');

export interface FakeHttp {
  url: string;
  hits: string[];
  close(): Promise<void>;
}

/** An HTTP server answering from `handler(path)`: [status, JSON body]. */
export function jsonServer(handler: (path: string) => [number, unknown]): Promise<FakeHttp> {
  return new Promise((resolve) => {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      const [status, body] = handler(req.url ?? '/');
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        hits,
        close: () => new Promise<void>((done) => server.close(() => done())),
      }),
    );
  });
}

/** An RDAP domain object (RFC 9083) as registries return it. */
export function rdapDomain(domain: string, p: { expires: number; registered?: number; statuses?: string[]; registrar?: string; nameservers?: string[]; dnssec?: boolean }) {
  return {
    objectClassName: 'domain',
    ldhName: domain.toUpperCase(),
    status: p.statuses ?? ['client transfer prohibited'],
    events: [
      { eventAction: 'registration', eventDate: new Date(p.registered ?? Date.UTC(2015, 2, 1)).toISOString() },
      { eventAction: 'expiration', eventDate: new Date(p.expires).toISOString() },
      { eventAction: 'last changed', eventDate: '2025-03-01T10:00:00Z' },
    ],
    entities: [
      {
        objectClassName: 'entity',
        handle: '292',
        roles: ['registrar'],
        vcardArray: ['vcard', [['version', {}, 'text', '4.0'], ['fn', {}, 'text', p.registrar ?? 'Example Registrar, Inc.']]],
      },
    ],
    nameservers: (p.nameservers ?? ['NS1.EXAMPLE-DNS.TEST', 'ns2.example-dns.test.']).map((n) => ({ objectClassName: 'nameserver', ldhName: n })),
    secureDNS: { delegationSigned: p.dnssec ?? false },
  };
}

/** A crt.sh JSON record. */
export function crtShRecord(p: { id: number; serial: string; issuer: string; cn: string; names?: string[]; notBefore?: number; notAfter?: number; logged?: number }) {
  const ts = (t: number) => new Date(t).toISOString().replace('Z', '').replace(/\.\d+$/, '');
  const now = Date.now();
  return {
    issuer_ca_id: 1,
    issuer_name: p.issuer,
    common_name: p.cn,
    name_value: (p.names ?? [p.cn]).join('\n'),
    id: p.id,
    entry_timestamp: ts(p.logged ?? now - DAY_MS),
    not_before: ts(p.notBefore ?? now - DAY_MS),
    not_after: ts(p.notAfter ?? now + 89 * DAY_MS),
    serial_number: p.serial,
    result_count: 2,
  };
}

// ---------------------------------------------------------------------------------------------
// Synthetic scan results (grading and change detection without a network)

export function certInfo(p: Partial<CertificateInfo> = {}): CertificateInfo {
  const now = Date.now();
  return {
    subject: 'O=Acme, CN=shop.acme.test',
    commonName: 'shop.acme.test',
    organization: 'Acme',
    issuer: 'C=US, O=Opsvorn Test PKI, CN=Opsvorn Test Issuing CA A',
    issuerCommonName: 'Opsvorn Test Issuing CA A',
    issuerOrganization: 'Opsvorn Test PKI',
    serial: '1001',
    notBefore: now - 10 * DAY_MS,
    notAfter: now + 80 * DAY_MS,
    fingerprint256: 'AA:BB',
    sans: ['shop.acme.test'],
    keyType: 'EC',
    keyBits: 256,
    keyCurve: 'P-256',
    signatureAlgorithm: 'ecdsa-with-SHA256',
    signatureHash: 'sha256',
    isCA: false,
    selfSigned: false,
    ocspUrls: ['http://ocsp.acme.test'],
    caIssuerUrls: ['http://pki.acme.test/ca.crt'],
    pem: '',
    ...p,
  };
}

const ROOT = certInfo({ subject: 'O=Opsvorn Test PKI, CN=Opsvorn Test Root CA', commonName: 'Opsvorn Test Root CA', organization: 'Opsvorn Test PKI', selfSigned: true, isCA: true, fingerprint256: 'RO:OT', serial: '01' });
const ISSUING = certInfo({ subject: 'O=Opsvorn Test PKI, CN=Opsvorn Test Issuing CA A', commonName: 'Opsvorn Test Issuing CA A', organization: 'Opsvorn Test PKI', isCA: true, fingerprint256: 'IS:SU', serial: '0A01' });

/** A clean, modern scan (grades A+ once graded) that individual tests then break. */
export function scanResult(p: Partial<CertScanResult> & { leaf?: Partial<CertificateInfo> } = {}): CertScanResult {
  const { leaf, ...rest } = p;
  return {
    at: Date.now(),
    ok: true,
    error: null,
    durationMs: 120,
    address: '127.0.0.1',
    servername: 'shop.acme.test',
    protocol: 'TLSv1.3',
    cipher: 'TLS_AES_128_GCM_SHA256',
    alpn: 'h2',
    keyExchange: 'X25519',
    trusted: true,
    trustError: null,
    trustSource: 'public',
    hostnameMatch: true,
    hostnameError: null,
    chain: [certInfo(leaf), ISSUING, ROOT],
    sentChain: ['AA:BB', 'IS:SU'],
    chainIssues: [],
    protocols: { TLSv1: false, 'TLSv1.1': false, 'TLSv1.2': true, 'TLSv1.3': true },
    ciphers: { forwardSecrecy: true, rsaKeyExchange: false, cbc: false, anonymous: false },
    ocsp: { stapled: true, status: 'good', producedAt: Date.now(), nextUpdate: Date.now() + DAY_MS, revokedAt: null, revocationReason: null, error: null },
    hsts: { header: 'max-age=63072000; includeSubDomains; preload', maxAge: 63_072_000, includeSubDomains: true, preload: true, preloadReady: false, httpStatus: 200, error: null },
    grade: null,
    score: null,
    gradeItems: [] as GradeItem[],
    ...rest,
  };
}

export const failedScan = (error = 'connect ECONNREFUSED 127.0.0.1:1'): CertScanResult =>
  scanResult({ ok: false, error, chain: [], sentChain: null, protocol: null, cipher: null, trusted: false, hostnameMatch: false, hsts: null });
