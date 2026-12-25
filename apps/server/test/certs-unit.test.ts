// Pure certificate logic: grading, change detection, parsing (DER, OCSP, crt.sh, RDAP), shared
// helpers and monitor discovery. No database or network.
import { X509Certificate } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  domainStatusOf,
  domainStatusProblem,
  dnField,
  expiryLevel,
  expirySeverity,
  formatDaysLeft,
  gradeFromScore,
  issuerLabel,
  minGrade,
  normalizeCertSettings,
  normalizeDomain,
  parseConnectAddress,
  parseImportText,
  publicDomain,
  registrableDomain,
} from '../src/shared/certs';
import { parseCrtSh, ctFlagsFor, issuerExpected } from '../src/telemetry/certs/ct';
import { parseOcspResponse, signatureAlgorithm } from '../src/telemetry/certs/der';
import { monitorTargets } from '../src/telemetry/certs/discovery';
import { endpointStatus, gradeScan, topIssues, trustFailure } from '../src/telemetry/certs/grade';
import { mintCa, mintCert } from '../src/telemetry/certs/mint';
import { parseRdapDomain } from '../src/telemetry/certs/rdap';
import { analyzeSentChain, certificateInfo, normalizeSerial, parseHsts, splitPemBundle } from '../src/telemetry/certs/scanner';
import { detectChanges, type PrevState } from '../src/telemetry/certs/store';
import { certInfo, crtShRecord, failedScan, fixture, fixtureBytes, rdapDomain, scanResult } from './certs-fixtures';

// The synthetic certificates are dated relative to the real clock.
const NOW = Date.now();
const x509 = (name: string) => new X509Certificate(fixture(name));
const graded = (r = scanResult(), kind: 'https' | 'tls' = 'https') => {
  const g = gradeScan(r, kind, NOW);
  return { ...r, grade: g.grade, score: g.score, gradeItems: g.items };
};
const item = (r: ReturnType<typeof graded>, id: string) => r.gradeItems.find((i) => i.id === id);
const at = (days: number) => NOW + days * DAY_MS;

describe('shared helpers', () => {
  it('maps scores to grades and picks the worse grade', () => {
    expect([95, 90, 85, 70, 55, 10].map(gradeFromScore)).toEqual(['A', 'A', 'B', 'C', 'D', 'F']);
    expect(minGrade('A+', 'B')).toBe('B');
    expect(minGrade('F', 'A')).toBe('F');
  });

  it('finds the deepest expiry threshold crossed and its severity', () => {
    const t = [30, 14, 7, 1];
    expect(expiryLevel(at(40), t, NOW)).toBeNull();
    expect(expiryLevel(at(20), t, NOW)).toBe(30);
    expect(expiryLevel(at(5), t, NOW)).toBe(7);
    expect(expiryLevel(at(0.5), t, NOW)).toBe(1);
    expect(expiryLevel(at(-2), t, NOW)).toBe(0);
    expect([0, 1, 7, 14, 30].map((l) => expirySeverity(l, t))).toEqual(['critical', 'critical', 'high', 'warning', 'info']);
    expect(expirySeverity(14, [14, 30])).toBe('critical');
  });

  it('formats time left', () => {
    expect(formatDaysLeft(null, NOW)).toBe('—');
    expect(formatDaysLeft(at(5.6), NOW)).toBe('5d left');
    expect(formatDaysLeft(at(0.25), NOW)).toBe('6h left');
    expect(formatDaysLeft(at(-0.4), NOW)).toBe('expired today');
    expect(formatDaysLeft(at(-3.2), NOW)).toBe('expired 3d ago');
  });

  it('derives domain health from expiry and registry status', () => {
    expect(domainStatusProblem(['client transfer prohibited', 'redemption period'])).toMatchObject({ code: 'redemptionperiod', severity: 'critical' });
    expect(domainStatusProblem(['inactive'])?.severity).toBe('high');
    expect(domainStatusProblem(['active', 'clientTransferProhibited'])).toBeNull();
    const base = { lastCheckedAt: NOW, statuses: [] as string[], lastError: null };
    expect(domainStatusOf({ ...base, lastCheckedAt: null, expiresAt: null }, NOW)).toBe('pending');
    expect(domainStatusOf({ ...base, expiresAt: at(200) }, NOW)).toBe('ok');
    expect(domainStatusOf({ ...base, expiresAt: at(20) }, NOW)).toBe('warning');
    expect(domainStatusOf({ ...base, expiresAt: at(3) }, NOW)).toBe('critical');
    expect(domainStatusOf({ ...base, expiresAt: at(200), statuses: ['pendingDelete'] }, NOW)).toBe('critical');
    expect(domainStatusOf({ ...base, expiresAt: at(200), statuses: ['inactive'] }, NOW)).toBe('warning');
    expect(domainStatusOf({ ...base, expiresAt: null, lastError: 'RDAP unavailable' }, NOW)).toBe('error');
  });

  it('reads distinguished names and labels issuers', () => {
    expect(dnField('C=US, O="Example, Inc.", CN=R3', 'O')).toBe('Example, Inc.');
    expect(dnField('C=US\nO=Acme\nCN=shop', 'cn')).toBe('shop');
    expect(dnField('C=US, O=Acme', 'CN')).toBeNull();
    expect(issuerLabel("C=US, O=Let's Encrypt, CN=R3")).toBe("Let's Encrypt R3");
    expect(issuerLabel('C=US, O=DigiCert Inc, CN=DigiCert Global G2 TLS RSA SHA256 2020 CA1')).toBe('DigiCert Global G2 TLS RSA SHA256 2020 CA1');
    expect(issuerLabel('CN=Internal CA')).toBe('Internal CA');
  });

  it('normalizes domains and finds the registrable part', () => {
    expect(registrableDomain('shop.acme.co.uk')).toBe('acme.co.uk');
    expect(registrableDomain('*.api.acme.com')).toBe('acme.com');
    expect(registrableDomain('10.0.0.1')).toBeNull();
    expect(registrableDomain('localhost')).toBeNull();
    expect(publicDomain('shop.acme.test')).toBeNull();
    expect(publicDomain('db.corp')).toBeNull();
    expect(publicDomain('www.example.com')).toBe('example.com');
    expect(normalizeDomain('https://Shop.Acme.com:8443/path?q=1')).toBe('shop.acme.com');
    expect(normalizeDomain('*.acme.com.')).toBe('acme.com');
    expect(normalizeDomain('10.0.0.1')).toBeNull();
    expect(normalizeDomain('intranet')).toBeNull();
    expect(normalizeDomain('bad_domain!.com')).toBeNull();
  });

  it('parses bulk imports: hosts, URLs, CSV, IPv6 and errors', () => {
    const { entries, errors } = parseImportText(
      [
        '# production',
        'Shop.Acme.com',
        'https://api.acme.com:8443/health',
        'mail.acme.com:993',
        'admin.acme.com:9443',
        'lb.acme.com,443,www.acme.com,Edge LB',
        '[2001:db8::1]:8443',
        '',
        'http://plain.acme.com',
        'not a host',
        'shop.acme.com',
        'edge.acme.com:70000',
      ].join('\n'),
    );
    expect(entries).toEqual([
      { line: 2, host: 'shop.acme.com', port: 443, kind: 'https' },
      { line: 3, host: 'api.acme.com', port: 8443, kind: 'https' },
      { line: 4, host: 'mail.acme.com', port: 993, kind: 'tls' },
      { line: 5, host: 'admin.acme.com', port: 9443, kind: 'https' },
      { line: 6, host: 'lb.acme.com', port: 443, servername: 'www.acme.com', label: 'Edge LB', kind: 'https' },
      { line: 7, host: '2001:db8::1', port: 8443, kind: 'https' },
    ]);
    expect(errors).toEqual([
      { line: 9, text: 'http://plain.acme.com', error: 'http:// has no TLS' },
      { line: 10, text: 'not a host', error: 'Expected host, host:port, a URL or CSV' },
      { line: 12, text: 'edge.acme.com:70000', error: 'Invalid port' },
    ]);
  });

  it('parses connect addresses with an optional port', () => {
    expect(parseConnectAddress('10.0.4.12')).toEqual({ host: '10.0.4.12', port: null });
    expect(parseConnectAddress(' lb.internal:8443 ')).toEqual({ host: 'lb.internal', port: 8443 });
    expect(parseConnectAddress('[2001:db8::7]:443')).toEqual({ host: '2001:db8::7', port: 443 });
    expect(parseConnectAddress('2001:db8::7')).toEqual({ host: '2001:db8::7', port: null });
    expect(parseConnectAddress('[2001:db8::7]')).toEqual({ host: '2001:db8::7', port: null });
    for (const bad of ['', 'lb.internal:0', 'lb.internal:65536', 'lb.internal:https', 'not a host', '[2001:db8::7]:x']) expect(parseConnectAddress(bad), bad).toBeNull();
  });

  it('fills settings defaults and clamps stored values', () => {
    const s = normalizeCertSettings({
      scanIntervalMinutes: 1,
      concurrency: '8',
      thresholds: [7, 30, 'x', 30, 0, 400, 14.4],
      minGrade: 'Z',
      rdapBootstrapUrl: 'ftp://nope',
      ctBaseUrl: 'https://ct.example.com/',
      noticeChannelIds: ['a', 'a', ' ', 3],
    });
    expect(s).toMatchObject({ scanIntervalMinutes: 5, concurrency: 8, thresholds: [30, 14, 7], minGrade: null, ctBaseUrl: 'https://ct.example.com', noticeChannelIds: ['a'] });
    expect(s.rdapBootstrapUrl).toBe('https://data.iana.org/rdap/dns.json');
    expect(normalizeCertSettings(null).domainThresholds).toEqual([60, 30, 14, 7]);
  });
});

describe('certificate parsing', () => {
  it('extracts certificate details', () => {
    const leaf = certificateInfo(x509('leaf.pem'));
    expect(leaf).toMatchObject({
      commonName: 'shop.acme.test',
      organization: 'Acme Test',
      issuerCommonName: 'Opsvorn Test Issuing CA A',
      issuerOrganization: 'Opsvorn Test PKI',
      serial: '1001',
      notBefore: Date.UTC(2025, 0, 1),
      notAfter: Date.UTC(2045, 0, 1),
      sans: ['shop.acme.test', '*.acme.test', 'localhost', '127.0.0.1'],
      keyType: 'EC',
      keyBits: 256,
      keyCurve: 'P-256',
      signatureAlgorithm: 'sha256WithRSAEncryption',
      signatureHash: 'sha256',
      isCA: false,
      selfSigned: false,
      ocspUrls: ['http://ocsp.opsvorn.test'],
      caIssuerUrls: ['http://pki.opsvorn.test/issuing-a.crt'],
    });
    expect(leaf.fingerprint256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(certificateInfo(x509('leaf-weak.pem'))).toMatchObject({ keyType: 'RSA', keyBits: 1024, signatureAlgorithm: 'sha1WithRSAEncryption', signatureHash: 'sha1' });
    expect(certificateInfo(x509('leaf-self-signed.pem')).selfSigned).toBe(true);
    expect(certificateInfo(x509('root.pem'))).toMatchObject({ isCA: true, selfSigned: true, keyType: 'RSA', keyBits: 2048 });
    expect(signatureAlgorithm(Buffer.from('not der'))).toEqual({ name: 'unknown', hash: null });
  });

  it('normalizes serials and splits PEM bundles', () => {
    expect(normalizeSerial('00:0A:1B')).toBe('a1b');
    expect(normalizeSerial('0000')).toBe('0');
    const bundle = `${fixture('root.pem')}\njunk\n-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n${fixture('issuing-a.pem')}`;
    expect(splitPemBundle(bundle).map((p) => new X509Certificate(p).subject.split('\n').pop())).toEqual(['CN=Opsvorn Test Root CA', 'CN=Opsvorn Test Issuing CA A']);
  });

  it('spots chain delivery problems in the order sent', () => {
    const [leaf, issuing, root, other] = [x509('leaf.pem'), x509('issuing-a.pem'), x509('root.pem'), x509('issuing-b.pem')];
    expect(analyzeSentChain([leaf])).toEqual([]);
    expect(analyzeSentChain([leaf, issuing])).toEqual([]);
    expect(analyzeSentChain([leaf, issuing, root])).toEqual(['root_sent']);
    expect(analyzeSentChain([leaf, root, issuing])).toEqual(['root_sent', 'misordered']);
    expect(analyzeSentChain([leaf, issuing, other])).toEqual(['extraneous']);
  });

  it('parses stapled OCSP responses', () => {
    const good = parseOcspResponse(fixtureBytes('ocsp-good.der'), '1001');
    expect(good).toMatchObject({ responseStatus: 0, status: 'good', revokedAt: null });
    expect(good.nextUpdate! > good.producedAt!).toBe(true);
    const revoked = parseOcspResponse(fixtureBytes('ocsp-revoked.der'), '1006');
    expect(revoked).toMatchObject({ status: 'revoked', revokedAt: Date.UTC(2025, 5, 1), revocationReason: 'keyCompromise' });
    // A response about another certificate says nothing about this one.
    expect(parseOcspResponse(fixtureBytes('ocsp-revoked.der'), '1001').status).toBeNull();
    expect(parseOcspResponse(Buffer.from([0x30, 0x03, 0x0a, 0x01, 0x03])).responseStatus).toBe(3);
  });

  it('reads HSTS headers and preload eligibility', () => {
    expect(parseHsts('max-age=63072000; includeSubDomains; preload', 'acme.com', 200)).toMatchObject({ maxAge: 63_072_000, includeSubDomains: true, preload: true, preloadReady: true });
    expect(parseHsts('max-age=63072000; includeSubDomains; preload', 'www.acme.com', 200).preloadReady).toBe(false);
    expect(parseHsts('max-age="300"', 'acme.com', 200)).toMatchObject({ maxAge: 300, includeSubDomains: false, preloadReady: false });
    expect(parseHsts(null, 'acme.com', 404)).toMatchObject({ header: null, maxAge: null, httpStatus: 404 });
  });

  it('mints certificates that verify against their issuer', () => {
    const ca = mintCa('Unit Root', 'Unit PKI');
    const leaf = mintCert(ca, { cn: 'api.unit.test', sans: ['api.unit.test', '10.1.2.3'], notAfter: Date.now() + 5 * DAY_MS, key: 'rsa2048', ocspUrl: 'http://ocsp.unit.test' });
    expect(leaf.x509.verify(ca.x509.publicKey)).toBe(true);
    expect(leaf.x509.checkIssued(ca.x509)).toBe(true);
    expect(ca.x509.ca).toBe(true);
    const info = certificateInfo(leaf.x509);
    expect(info).toMatchObject({ commonName: 'api.unit.test', sans: ['api.unit.test', '10.1.2.3'], keyType: 'RSA', keyBits: 2048, signatureHash: 'sha256', ocspUrls: ['http://ocsp.unit.test'] });
    expect(Math.round((info.notAfter - Date.now()) / DAY_MS)).toBe(5);
    expect(leaf.x509.checkHost('api.unit.test')).toBe('api.unit.test');
  });
});

describe('grading', () => {
  it('gives A+ to a modern, complete configuration', () => {
    const r = graded();
    expect(r.grade).toBe('A+');
    expect(r.score).toBe(100);
    expect(r.gradeItems.filter((i) => i.status === 'fail' || i.status === 'warn')).toEqual([]);
    expect(endpointStatus(r, NOW)).toBe('ok');
    expect(trustFailure(r, NOW)).toBeNull();
  });

  it('holds A+ back without TLS 1.3 or a long HSTS, but not for plain TLS services', () => {
    const noTls13 = graded(scanResult({ protocols: { TLSv1: false, 'TLSv1.1': false, 'TLSv1.2': true, 'TLSv1.3': false } }));
    expect(noTls13.grade).toBe('A');
    expect(item(noTls13, 'tls13')).toMatchObject({ status: 'warn', impact: 5, issue: 'No TLS 1.3' });
    const shortHsts = graded(scanResult({ hsts: parseHsts('max-age=300', 'shop.acme.test', 200) }));
    expect(shortHsts.grade).toBe('A');
    expect(item(shortHsts, 'hsts')).toMatchObject({ status: 'warn', issue: 'Short HSTS' });
    expect(item(shortHsts, 'hsts')!.detail).toContain('5 minutes');
    expect(graded(scanResult({ hsts: null }), 'tls').grade).toBe('A+');
  });

  it('caps the grade on hard failures', () => {
    const expired = graded(scanResult({ leaf: { notBefore: at(-400), notAfter: at(-3) }, trusted: false, trustError: 'CERT_HAS_EXPIRED' }));
    expect(expired.grade).toBe('F');
    expect(item(expired, 'expiry')).toMatchObject({ status: 'fail', cap: 'F', issue: 'Expired' });
    // The expiry item explains it; trust does not count the same problem twice.
    expect(item(expired, 'trust')).toMatchObject({ status: 'fail', cap: null });
    expect(trustFailure(expired, NOW)).toBeNull();
    expect(endpointStatus(expired, NOW)).toBe('critical');

    const mismatch = graded(scanResult({ hostnameMatch: false }));
    expect(mismatch.grade).toBe('F');
    expect(trustFailure(mismatch, NOW)).toBe('Hostname mismatch');

    const revoked = graded(scanResult({ ocsp: { stapled: true, status: 'revoked', producedAt: NOW, nextUpdate: null, revokedAt: Date.UTC(2026, 0, 2), revocationReason: 'keyCompromise', error: null } }));
    expect(revoked.grade).toBe('F');
    expect(item(revoked, 'revocation')!.detail).toBe('Revoked on 2026-01-02 (keyCompromise) according to the stapled OCSP response.');
    expect(trustFailure(revoked, NOW)).toBe('Certificate revoked');

    const selfSigned = graded(scanResult({ trusted: false, trustError: 'DEPTH_ZERO_SELF_SIGNED_CERT', leaf: { selfSigned: true } }));
    expect(selfSigned.grade).toBe('F');
    expect(item(selfSigned, 'trust')!.detail).toContain('add the certificate as an internal CA');
    expect(trustFailure(selfSigned, NOW)).toBe('Self-signed certificate');

    const anon = graded(scanResult({ ciphers: { forwardSecrecy: true, rsaKeyExchange: false, cbc: false, anonymous: true } }));
    expect(anon.grade).toBe('F');
  });

  it('caps a missing intermediate at B when AIA can repair it and F otherwise', () => {
    const incomplete = { trusted: false, trustError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', chainIssues: ['incomplete' as const] };
    const repairable = graded(scanResult(incomplete));
    expect(repairable.grade).toBe('B');
    expect(item(repairable, 'trust')).toMatchObject({ cap: 'B', issue: 'Intermediate missing' });
    expect(trustFailure(repairable, NOW)).toBe('Intermediate certificate missing');
    expect(endpointStatus(repairable, NOW)).toBe('warning');
    expect(graded(scanResult({ ...incomplete, leaf: { caIssuerUrls: [] } })).grade).toBe('F');
  });

  it('downgrades weak keys, SHA-1, legacy protocols and missing forward secrecy', () => {
    expect(graded(scanResult({ leaf: { keyType: 'RSA', keyBits: 1024, keyCurve: null } })).grade).toBe('C');
    expect(graded(scanResult({ leaf: { keyType: 'RSA', keyBits: 512, keyCurve: null } })).grade).toBe('F');
    expect(graded(scanResult({ leaf: { signatureHash: 'sha1', signatureAlgorithm: 'sha1WithRSAEncryption' } })).grade).toBe('C');
    expect(graded(scanResult({ leaf: { signatureHash: 'md5', signatureAlgorithm: 'md5WithRSAEncryption' } })).grade).toBe('F');
    const legacy = graded(scanResult({ protocols: { TLSv1: true, 'TLSv1.1': true, 'TLSv1.2': true, 'TLSv1.3': true } }));
    expect(legacy.grade).toBe('B');
    expect(item(legacy, 'protocols')!.issue).toBe('TLS 1.0/TLS 1.1 enabled');
    expect(graded(scanResult({ ciphers: { forwardSecrecy: false, rsaKeyExchange: true, cbc: false, anonymous: false } })).grade).toBe('B');
  });

  it('deducts points for warnings and lists the worst issues first', () => {
    const r = graded(
      scanResult({
        leaf: { notAfter: at(5) },
        ciphers: { forwardSecrecy: true, rsaKeyExchange: true, cbc: true, anonymous: false },
        ocsp: { stapled: false, status: null, producedAt: null, nextUpdate: null, revokedAt: null, revocationReason: null, error: null },
        hsts: parseHsts(null, 'shop.acme.test', 200),
        sentChain: ['IS:SU', 'AA:BB'],
        chainIssues: ['misordered'],
        protocols: { TLSv1: false, 'TLSv1.1': true, 'TLSv1.2': true, 'TLSv1.3': true },
      }),
    );
    // 100 - expiry 15 - RSA kx 5 - CBC 3 - order 3 - stapling 3 - HSTS 5 = 66 (C), TLS 1.1 caps at B anyway.
    expect(r.score).toBe(66);
    expect(r.grade).toBe('C');
    expect(topIssues(r.gradeItems)).toEqual(['TLS 1.1 enabled', 'Expires in 5 days', 'RSA key exchange', 'No HSTS']);
    expect(endpointStatus(r, NOW)).toBe('critical');
  });

  it('marks failed scans and 30-day expiries', () => {
    expect(endpointStatus(null, NOW)).toBe('pending');
    expect(endpointStatus(failedScan(), NOW)).toBe('error');
    expect(gradeScan(failedScan(), 'https', NOW)).toEqual({ grade: 'F', score: 0, items: [] });
    expect(endpointStatus(graded(scanResult({ leaf: { notAfter: at(20) } })), NOW)).toBe('warning');
  });

  it('flags publicly trusted certificates issued for over 398 days', () => {
    const long = graded(scanResult({ leaf: { notBefore: at(-30), notAfter: at(800) } }));
    expect(item(long, 'lifetime')).toMatchObject({ status: 'warn', issue: 'Lifetime over 398 days' });
    expect(item(graded(scanResult({ trustSource: 'internal', leaf: { notBefore: at(-30), notAfter: at(800) } })), 'lifetime')!.status).toBe('info');
  });
});

describe('change detection', () => {
  const opts = { renewalWindowDays: 30, unreachableAfter: 3 };
  const prevOf = (r: ReturnType<typeof graded>, over: Partial<PrevState> = {}): PrevState => ({
    fingerprint: r.chain[0]!.fingerprint256,
    serial: r.chain[0]!.serial,
    notAfter: r.chain[0]!.notAfter,
    issuer: 'Opsvorn Test PKI',
    grade: r.grade,
    consecutiveFailures: 0,
    result: r,
    ...over,
  });
  const kinds = (d: Array<{ kind: string }>) => d.map((c) => c.kind);

  it('records the first certificate seen', () => {
    const next = graded();
    const [c] = detectChanges({ fingerprint: null, serial: null, notAfter: null, issuer: null, grade: null, consecutiveFailures: 0, result: null }, next, opts, NOW);
    expect(c).toMatchObject({ kind: 'first_seen', expected: true, title: 'First seen: shop.acme.test from Opsvorn Test PKI' });
  });

  it('tells renewals from unexpected replacements', () => {
    const old = graded(scanResult({ leaf: { notAfter: at(10) } }));
    const renewed = graded(scanResult({ leaf: { fingerprint256: 'CC:DD', serial: '1002', notAfter: at(90) } }));
    const [c] = detectChanges(prevOf(old), renewed, opts, NOW);
    expect(c).toMatchObject({ kind: 'renewed', severity: 'info', expected: true });
    expect(c!.detail).toContain('had 10 days left');

    const early = graded(scanResult({ leaf: { notAfter: at(200) } }));
    const replaced = detectChanges(prevOf(early), renewed, opts, NOW);
    expect(replaced[0]).toMatchObject({ kind: 'replaced', severity: 'warning', expected: false, title: 'Replaced 200 days before expiry' });
  });

  it('reports issuer and key changes with a replacement', () => {
    const old = graded(scanResult({ leaf: { notAfter: at(10) } }));
    const next = graded(
      scanResult({ leaf: { fingerprint256: 'EE:FF', serial: '2001', notAfter: at(90), issuerOrganization: 'Other Test Trust Services', keyType: 'RSA', keyBits: 2048, keyCurve: null } }),
    );
    const changes = detectChanges(prevOf(old), next, opts, NOW);
    expect(kinds(changes)).toEqual(['renewed', 'issuer_changed', 'key_changed']);
    expect(changes[1]!.title).toBe('Issuer changed from Opsvorn Test PKI to Other Test Trust Services');
    expect(changes[2]!.title).toBe('Key changed from EC P-256 to RSA 2048');
  });

  it('records trust breaking and recovering', () => {
    const ok = graded();
    const broken = graded(scanResult({ hostnameMatch: false }));
    const down = detectChanges(prevOf(ok), broken, opts, NOW);
    expect(kinds(down)).toEqual(['chain_broken', 'grade_dropped']);
    expect(down[0]).toMatchObject({ severity: 'critical', title: 'Stopped validating: Hostname mismatch' });
    expect(down[1]).toMatchObject({ severity: 'critical', title: 'Grade dropped from A+ to F', detail: 'New findings: Hostname mismatch.' });
    const up = detectChanges(prevOf(broken), ok, opts, NOW);
    expect(kinds(up)).toEqual(['chain_fixed', 'grade_improved']);
    expect(up[1]!.detail).toBe('Fixed: Hostname mismatch.');
  });

  it('ignores grade moves caused only by time passing', () => {
    const fresh = graded();
    const ageing = graded(scanResult({ leaf: { notAfter: at(5) } }));
    expect(ageing.grade).not.toBe(fresh.grade);
    expect(detectChanges(prevOf(fresh), ageing, opts, NOW)).toEqual([]);
  });

  it('notes an endpoint going unreachable once and coming back', () => {
    const ok = graded();
    expect(detectChanges(prevOf(ok, { consecutiveFailures: 1 }), failedScan(), opts, NOW)).toEqual([]);
    const [down] = detectChanges(prevOf(ok, { consecutiveFailures: 2 }), failedScan(), opts, NOW);
    expect(down).toMatchObject({ kind: 'unreachable', title: 'Unreachable for 3 scans' });
    expect(detectChanges(prevOf(ok, { consecutiveFailures: 3 }), failedScan(), opts, NOW)).toEqual([]);
    expect(kinds(detectChanges(prevOf(ok, { consecutiveFailures: 5 }), ok, opts, NOW))).toEqual(['recovered']);
  });
});

describe('certificate transparency and RDAP parsing', () => {
  it('parses crt.sh records', () => {
    const rec = crtShRecord({ id: 42, serial: '00ABCD', issuer: "C=US, O=Let's Encrypt, CN=R11", cn: 'Shop.Acme.com', names: ['shop.acme.com', 'WWW.acme.com'], notBefore: Date.UTC(2026, 0, 1), notAfter: Date.UTC(2026, 3, 1), logged: Date.UTC(2026, 0, 1, 1) });
    expect(parseCrtSh(rec)).toEqual({
      logId: '42',
      serial: 'abcd',
      issuer: "C=US, O=Let's Encrypt, CN=R11",
      commonName: 'shop.acme.com',
      names: ['shop.acme.com', 'www.acme.com'],
      notBefore: Date.UTC(2026, 0, 1),
      notAfter: Date.UTC(2026, 3, 1),
      loggedAt: Date.UTC(2026, 0, 1, 1),
    });
    expect(parseCrtSh({ id: 1, issuer_name: 'x' })).toBeNull();
  });

  it('flags certificates from unexpected issuers and ones not deployed', () => {
    const le = { issuer: "C=US, O=Let's Encrypt, CN=R11" };
    const other = { issuer: 'C=GB, O=Sectigo Limited, CN=Sectigo RSA Domain Validation Secure Server CA' };
    const configured = { patterns: ["let's encrypt", 'letsencrypt'], basis: 'configured' as const };
    expect(issuerExpected(le.issuer, configured)).toBe(true);
    expect(issuerExpected(other.issuer, configured)).toBe(false);
    expect(issuerExpected(other.issuer, { patterns: [], basis: 'none' })).toBeNull();
    expect(ctFlagsFor(other, false, true, configured)).toEqual(['unknown_cert', 'unexpected_issuer']);
    expect(ctFlagsFor(le, true, true, configured)).toEqual([]);
    expect(ctFlagsFor(le, false, false, configured)).toEqual([]);
    expect(ctFlagsFor(other, false, false, { patterns: [], basis: 'none' })).toEqual([]);
  });

  it('extracts registration details from RDAP', () => {
    const info = parseRdapDomain(rdapDomain('acme.com', { expires: Date.UTC(2027, 2, 1), statuses: ['client transfer prohibited'], dnssec: true }), 'https://rdap.test/domain/acme.com');
    expect(info).toEqual({
      registrar: 'Example Registrar, Inc.',
      registeredAt: Date.UTC(2015, 2, 1),
      expiresAt: Date.UTC(2027, 2, 1),
      lastChangedAt: Date.parse('2025-03-01T10:00:00Z'),
      statuses: ['client transfer prohibited'],
      nameservers: ['ns1.example-dns.test', 'ns2.example-dns.test'],
      dnssec: true,
      url: 'https://rdap.test/domain/acme.com',
    });
    // Registrars nested under a reseller entity are found too.
    const nested = { entities: [{ roles: ['reseller'], entities: [{ roles: ['registrar'], handle: 'R-1' }] }] };
    expect(parseRdapDomain(nested, 'u')).toMatchObject({ registrar: 'R-1', expiresAt: null, statuses: [], nameservers: [], dnssec: null });
  });
});

describe('discovery from monitors', () => {
  it('finds TLS endpoints in every monitor type that checks one', () => {
    expect(monitorTargets({ type: 'http', config: { url: 'https://Shop.Acme.com/health' } })).toEqual([{ host: 'shop.acme.com', port: 443, servername: '', kind: 'https' }]);
    expect(monitorTargets({ type: 'http', config: { url: 'http://shop.acme.com' } })).toEqual([]);
    expect(monitorTargets({ type: 'http', config: { url: 'https://shop.acme.com', ignoreTls: true } })).toEqual([]);
    expect(monitorTargets({ type: 'tls', config: { host: 'mail.acme.com', port: 993, servername: 'imap.acme.com' } })).toEqual([{ host: 'mail.acme.com', port: 993, servername: 'imap.acme.com', kind: 'tls' }]);
    expect(monitorTargets({ type: 'tcp', config: { host: 'db.acme.com', port: 5432 } })).toEqual([]);
    expect(monitorTargets({ type: 'tcp', config: { host: 'db.acme.com', port: 8443, tls: true } })).toEqual([{ host: 'db.acme.com', port: 8443, servername: '', kind: 'https' }]);
    expect(
      monitorTargets({
        type: 'api',
        config: {
          variables: { base: 'https://api.acme.com' },
          steps: [{ url: '{{base}}/login' }, { url: '{{base}}/cart' }, { url: '{{missing}}/x' }, { url: 'https://legacy.acme.com:8443/', ignoreTls: true }, { url: 'https://pay.acme.com:8443/' }],
        },
      }),
    ).toEqual([
      { host: 'api.acme.com', port: 443, servername: '', kind: 'https' },
      { host: 'pay.acme.com', port: 8443, servername: '', kind: 'https' },
    ]);
    expect(
      monitorTargets({
        type: 'browser',
        config: { steps: [{ action: 'goto', value: 'https://shop.acme.com/' }, { action: 'click', value: 'https://ignored.acme.com' }], script: "await page.goto('https://checkout.acme.com/cart'); fetch(`https://${host}/x`)" },
      }),
    ).toEqual([
      { host: 'shop.acme.com', port: 443, servername: '', kind: 'https' },
      { host: 'checkout.acme.com', port: 443, servername: '', kind: 'https' },
    ]);
    expect(monitorTargets({ type: 'dns', config: { hostname: 'acme.com' } })).toEqual([]);
  });
});
