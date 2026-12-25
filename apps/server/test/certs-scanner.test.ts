// The scanner against real TLS servers on 127.0.0.1 serving the fixture PKI (see
// fixtures/certs/generate.sh): chain problems, legacy protocols, revocation, HSTS and failures.
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { DAY_MS } from '../src/shared/certs';
import { mintCa, mintCert } from '../src/telemetry/certs/mint';
import { scanEndpoint, type ScanTarget } from '../src/telemetry/certs/scanner';
import { chainOf, fixture, fixtureBytes, tlsServer, type FakeTlsServer, type TlsServerOptions } from './certs-fixtures';

const extraCa = [fixture('root.pem')];
const issuing = fixture('issuing-a.pem');
const open: Array<{ close(): Promise<void> }> = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.close()));
});

async function serve(opts: TlsServerOptions): Promise<FakeTlsServer> {
  const s = await tlsServer(opts);
  open.push(s);
  return s;
}

const scan = (port: number, host = 'shop.acme.test', more: Partial<ScanTarget> = {}, ca = extraCa) =>
  scanEndpoint({ host, port, address: '127.0.0.1', kind: 'https', ...more }, { timeoutMs: 4000, extraCa: ca, ocspFetch: false, aiaFetch: false, crlFetch: false });

const leaf = { key: fixture('leaf.key.pem'), cert: chainOf(fixture('leaf.pem'), issuing) };
const failing = (r: Awaited<ReturnType<typeof scan>>) => r.gradeItems.filter((i) => i.status === 'fail').map((i) => i.id);

describe('certificate scanner', () => {
  it('grades a complete chain with stapling and HSTS A+', async () => {
    const s = await serve({ ...leaf, ocsp: fixtureBytes('ocsp-good.der'), hsts: 'max-age=63072000; includeSubDomains; preload' });
    const r = await scan(s.port);
    expect(r).toMatchObject({ ok: true, error: null, address: '127.0.0.1', servername: 'shop.acme.test', protocol: 'TLSv1.3', trusted: true, trustSource: 'internal', hostnameMatch: true, grade: 'A+' });
    expect(r.chain.map((c) => c.commonName)).toEqual(['shop.acme.test', 'Opsvorn Test Issuing CA A', 'Opsvorn Test Root CA']);
    expect(r.sentChain).toEqual([r.chain[0]!.fingerprint256, r.chain[1]!.fingerprint256]);
    expect(r.chainIssues).toEqual([]);
    expect(r.protocols).toEqual({ TLSv1: false, 'TLSv1.1': false, 'TLSv1.2': true, 'TLSv1.3': true });
    expect(r.ciphers).toMatchObject({ forwardSecrecy: true, anonymous: false });
    expect(r.ocsp).toMatchObject({ stapled: true, status: 'good', error: null });
    expect(r.hsts).toMatchObject({ maxAge: 63_072_000, includeSubDomains: true, preload: true, httpStatus: 200 });
    // The fixture server does not offer ALPN.
    expect(r.alpn).toBeNull();
    expect(r.keyExchange).toBeTruthy();
    expect(failing(r)).toEqual([]);
  });

  it('reports an untrusted private CA until its root is configured', async () => {
    const s = await serve(leaf);
    const r = await scan(s.port, 'shop.acme.test', {}, []);
    expect(r).toMatchObject({ ok: true, trusted: false, trustError: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', trustSource: null, grade: 'F' });
    expect(r.gradeItems.find((i) => i.id === 'trust')!.detail).toContain('add its root as an internal CA');
  });

  it('detects a missing intermediate and a misordered chain', async () => {
    const incomplete = await serve({ key: leaf.key, cert: fixture('leaf.pem') });
    const a = await scan(incomplete.port);
    expect(a).toMatchObject({ trusted: false, trustError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', grade: 'B' });
    expect(a.chainIssues).toEqual(['incomplete']);
    expect(failing(a)).toEqual(['trust']);

    const misordered = await serve({ key: leaf.key, cert: chainOf(fixture('leaf.pem'), fixture('root.pem'), issuing), hsts: 'max-age=300' });
    const b = await scan(misordered.port);
    expect(b.trusted).toBe(true);
    expect(b.sentChain).toHaveLength(3);
    expect(b.chainIssues).toEqual(['root_sent', 'misordered']);
    expect(b.grade).toBe('B');
    expect(b.gradeItems.find((i) => i.id === 'chain')).toMatchObject({ status: 'warn', issue: 'Chain out of order' });
    expect(b.gradeItems.find((i) => i.id === 'hsts')).toMatchObject({ status: 'warn', issue: 'Short HSTS' });
  });

  it('fails a legacy server: TLS 1.0, anonymous suites, RSA 1024 and SHA-1', async () => {
    const s = await serve({ key: fixture('leaf-weak.key.pem'), cert: chainOf(fixture('leaf-weak.pem'), issuing), minVersion: 'TLSv1', maxVersion: 'TLSv1.2', ciphers: 'ALL:@SECLEVEL=0' });
    const r = await scan(s.port, 'legacy.acme.test');
    expect(r.grade).toBe('F');
    expect(r.protocol).toBe('TLSv1.2');
    expect(r.protocols).toEqual({ TLSv1: true, 'TLSv1.1': true, 'TLSv1.2': true, 'TLSv1.3': false });
    expect(r.ciphers).toMatchObject({ rsaKeyExchange: true, cbc: true, anonymous: true });
    expect(failing(r)).toEqual(expect.arrayContaining(['key', 'signature', 'protocols', 'anonymous']));
    expect(r.chain[0]).toMatchObject({ keyType: 'RSA', keyBits: 1024, signatureHash: 'sha1' });
  });

  it('fails self-signed, expired, mismatched and revoked certificates', async () => {
    const selfSigned = await serve({ key: fixture('leaf-self-signed.key.pem'), cert: fixture('leaf-self-signed.pem') });
    const a = await scan(selfSigned.port, 'self.acme.test');
    expect(a).toMatchObject({ trusted: false, trustError: 'DEPTH_ZERO_SELF_SIGNED_CERT', grade: 'F' });
    expect(a.chainIssues).toEqual(['self_signed']);

    const expired = await serve({ key: fixture('leaf-expired.key.pem'), cert: chainOf(fixture('leaf-expired.pem'), issuing) });
    const b = await scan(expired.port, 'old.acme.test');
    expect(b).toMatchObject({ trusted: false, trustError: 'CERT_HAS_EXPIRED', grade: 'F' });
    expect(b.gradeItems.find((i) => i.id === 'expiry')).toMatchObject({ status: 'fail', issue: 'Expired' });

    const wrongHost = await serve({ key: fixture('leaf-wrong-host.key.pem'), cert: chainOf(fixture('leaf-wrong-host.pem'), issuing) });
    const c = await scan(wrongHost.port);
    expect(c).toMatchObject({ trusted: true, hostnameMatch: false, grade: 'F' });
    expect(c.hostnameError).toContain('intranet.other.test');

    const revoked = await serve({ key: fixture('leaf-revoked.key.pem'), cert: chainOf(fixture('leaf-revoked.pem'), issuing), ocsp: fixtureBytes('ocsp-revoked.der') });
    const d = await scan(revoked.port, 'revoked.acme.test');
    expect(d.ocsp).toMatchObject({ stapled: true, status: 'revoked', revokedAt: Date.UTC(2025, 5, 1), revocationReason: 'keyCompromise' });
    expect(d.grade).toBe('F');
  });

  it('checks the SNI name rather than the host it connects to', async () => {
    const s = await serve(leaf);
    const r = await scan(s.port, 'lb-1.internal.test', { servername: 'shop.acme.test' });
    expect(r).toMatchObject({ servername: 'shop.acme.test', hostnameMatch: true });
    // IP targets send no SNI and match IP SANs.
    const ip = await scanEndpoint({ host: '127.0.0.1', port: s.port, kind: 'tls' }, { timeoutMs: 4000, extraCa, ocspFetch: false });
    expect(ip).toMatchObject({ servername: null, hostnameMatch: true, hsts: null });
    expect(ip.gradeItems.some((i) => i.id === 'hsts')).toBe(false);
  });

  it('warns about a certificate expiring within a week', async () => {
    const ca = mintCa('Scanner Test Root', 'Scanner PKI');
    const soon = mintCert(ca, { cn: 'soon.acme.test', sans: ['soon.acme.test'], notAfter: Date.now() + 5.5 * DAY_MS });
    const s = await serve({ key: soon.key, cert: soon.cert, hsts: 'max-age=31536000' });
    const r = await scan(s.port, 'soon.acme.test', {}, [ca.cert]);
    expect(r.trusted).toBe(true);
    expect(r.gradeItems.find((i) => i.id === 'expiry')).toMatchObject({ status: 'warn', impact: 15, issue: 'Expires in 5 days' });
    expect(r.grade).toBe('B');
  });

  it('asks the OCSP responder when the server does not staple', async () => {
    const asked: string[] = [];
    const responder = http.createServer((req, res) => {
      asked.push(`${req.method} ${req.headers['content-type']}`);
      req.resume();
      req.on('end', () => res.writeHead(200, { 'content-type': 'application/ocsp-response' }).end(fixtureBytes('ocsp-good.der')));
    });
    await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r));
    open.push({ close: () => new Promise<void>((r) => responder.close(() => r())) });
    // Same serial as the fixture OCSP response (0x1001); the response is matched by serial.
    const ca = mintCa('OCSP Test Root');
    const cert = mintCert(ca, { cn: 'shop.acme.test', serial: Buffer.from([0x10, 0x01]), ocspUrl: `http://127.0.0.1:${(responder.address() as AddressInfo).port}/` });
    const s = await serve({ key: cert.key, cert: chainOf(cert, ca) });
    const r = await scanEndpoint({ host: 'shop.acme.test', port: s.port, address: '127.0.0.1', kind: 'tls' }, { timeoutMs: 4000, extraCa: [ca.cert] });
    expect(asked).toEqual(['POST application/ocsp-request']);
    expect(r.ocsp).toMatchObject({ stapled: false, status: 'good', error: null });
    expect(r.gradeItems.find((i) => i.id === 'stapling')).toMatchObject({ status: 'warn', issue: 'No OCSP stapling' });
  });

  it('reports connection failures without a certificate', async () => {
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    const refused = await scan(port);
    expect(refused).toMatchObject({ ok: false, error: 'Connection refused', grade: null, chain: [] });

    const silent = net.createServer(() => {});
    const sockets: net.Socket[] = [];
    silent.on('connection', (c) => sockets.push(c));
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    open.push({ close: () => new Promise<void>((r) => (sockets.forEach((c) => c.destroy()), silent.close(() => r()))) });
    const started = Date.now();
    const hung = await scanEndpoint({ host: 'shop.acme.test', port: (silent.address() as AddressInfo).port, address: '127.0.0.1', kind: 'https' }, { timeoutMs: 600 });
    expect(hung).toMatchObject({ ok: false, error: 'Timed out after 1s' });
    expect(Date.now() - started).toBeLessThan(3000);

    const plain = http.createServer((_req, res) => res.end('hello'));
    await new Promise<void>((r) => plain.listen(0, '127.0.0.1', r));
    open.push({ close: () => new Promise<void>((r) => plain.close(() => r())) });
    const notTls = await scan((plain.address() as AddressInfo).port);
    expect(notTls).toMatchObject({ ok: false });
    expect(notTls.error).toMatch(/^Not a TLS endpoint \(the server did not answer with TLS\)\. If it upgrades with STARTTLS/);
  });

  it('sees a renewed certificate on the next scan', async () => {
    const s = await serve(leaf);
    const before = await scan(s.port);
    s.serve({ key: fixture('leaf-renewed.key.pem'), cert: chainOf(fixture('leaf-renewed.pem'), issuing) });
    const after = await scan(s.port);
    expect(before.chain[0]!.serial).toBe('1001');
    expect(after.chain[0]!.serial).toBe('1002');
    expect(after.chain[0]!.fingerprint256).not.toBe(before.chain[0]!.fingerprint256);
  });
});
