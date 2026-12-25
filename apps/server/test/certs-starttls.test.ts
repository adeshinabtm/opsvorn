// STARTTLS endpoints (SMTP, IMAP, POP3, FTP, LDAP, XMPP, PostgreSQL, MySQL), AIA chain repair and
// CRL revocation, against fake servers on 127.0.0.1 and a freshly minted PKI.
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DAY_MS, parseImportText, type CertEndpointKind, type StartTlsKind } from '../src/shared/certs';
import { monitorTargets } from '../src/telemetry/certs/discovery';
import { mintCa, mintCert, mintCrl, type MintedCert } from '../src/telemetry/certs/mint';
import { clearCrlCache, scanEndpoint, type ScanOptions } from '../src/telemetry/certs/scanner';
import { chainOf, tlsServer } from './certs-fixtures';

const root = mintCa('Opsvorn STARTTLS Root', 'Opsvorn Test');
const issuing = mintCert(root, { cn: 'Opsvorn STARTTLS Issuing CA', o: 'Opsvorn Test', ca: true });
const mail = mintCert(issuing, { cn: 'mail.acme.test' });
const mailContext = tls.createSecureContext({ key: mail.key, cert: chainOf(mail, issuing) });

const open: Array<{ close(): Promise<void> }> = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.close()));
});

const OPTIONS: ScanOptions = { timeoutMs: 4000, extraCa: [root.cert], ocspFetch: false, aiaFetch: false, crlFetch: false };
const scan = (port: number, kind: CertEndpointKind, host = 'mail.acme.test', options: Partial<ScanOptions> = {}) =>
  scanEndpoint({ host, port, address: '127.0.0.1', kind }, { ...OPTIONS, ...options });
const failing = (r: Awaited<ReturnType<typeof scan>>) => r.gradeItems.filter((i) => i.status === 'fail').map((i) => i.id);

// ------------------------------------------------------------------------- fake STARTTLS servers

/** The server side of the plain-text dialog before the upgrade. */
class Dialog {
  private buf = Buffer.alloc(0);
  private wake: (() => void) | null = null;
  private readonly onData = (d: Buffer) => {
    this.buf = Buffer.concat([this.buf, d]);
    this.wake?.();
  };
  constructor(readonly sock: net.Socket) {
    sock.on('data', this.onData);
  }
  private next() {
    return new Promise<void>((resolve) => (this.wake = resolve));
  }
  async line(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf(0x0a);
      if (i >= 0) {
        const line = this.buf.toString('latin1', 0, i).replace(/\r$/, '');
        this.buf = this.buf.subarray(i + 1);
        return line;
      }
      await this.next();
    }
  }
  async bytes(n: number): Promise<Buffer> {
    while (this.buf.length < n) await this.next();
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async until(re: RegExp): Promise<string> {
    for (;;) {
      const m = re.exec(this.buf.toString('latin1'));
      if (m) {
        this.buf = this.buf.subarray(m.index + m[0].length);
        return m[0];
      }
      await this.next();
    }
  }
  write(data: string | Buffer) {
    this.sock.write(data);
  }
  /**
   * MySQL clients send the ClientHello right behind the SSLRequest without waiting, so both can
   * arrive in one read: hand the leftover bytes back for the TLS socket to consume.
   */
  detach() {
    this.sock.off('data', this.onData);
    this.sock.pause();
    if (this.buf.length) this.sock.unshift(this.buf);
    this.buf = Buffer.alloc(0);
  }
}

/** LDAPMessage { messageID 1, ExtendedResponse { resultCode, matchedDN "", diagnosticMessage } }. */
function ldapResponse(code: number, diagnostic = ''): Buffer {
  const diag = Buffer.from(diagnostic);
  const op = Buffer.concat([Buffer.from([0x0a, 0x01, code, 0x04, 0x00, 0x04, diag.length]), diag]);
  const body = Buffer.concat([Buffer.from([0x02, 0x01, 0x01, 0x78, op.length]), op]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/** A MySQL 8 initial handshake (protocol 10), with or without the CLIENT_SSL capability. */
function mysqlGreeting(ssl: boolean): Buffer {
  const u16 = (n: number) => Buffer.from([n & 0xff, n >> 8]);
  const body = Buffer.concat([
    Buffer.from([10]),
    Buffer.from('8.0.36\0', 'latin1'),
    Buffer.from([7, 0, 0, 0]),
    Buffer.from('abcdefgh', 'latin1'),
    Buffer.from([0]),
    u16(ssl ? 0xffff : 0xf7ff),
    Buffer.from([255]),
    u16(2),
    u16(0xdfff),
    Buffer.from([21]),
    Buffer.alloc(10),
    Buffer.from('ijklmnopqrst\0', 'latin1'),
    Buffer.from('caching_sha2_password\0', 'latin1'),
  ]);
  const header = Buffer.alloc(4);
  header.writeUIntLE(body.length, 0, 3);
  return Buffer.concat([header, body]);
}

/** Plays the server side up to the upgrade; true to switch to TLS. `refuse` declines the upgrade. */
type Script = (d: Dialog, refuse: boolean, seen: { to?: string }) => Promise<boolean>;

const SCRIPTS: Record<StartTlsKind, Script> = {
  async smtp(d, refuse) {
    d.write('220 mail.acme.test ESMTP ready\r\n');
    if (!/^EHLO \S+$/.test(await d.line())) return false;
    d.write(`250-mail.acme.test greets you\r\n250-PIPELINING\r\n250-SIZE 35882577\r\n${refuse ? '' : '250-STARTTLS\r\n'}250 8BITMIME\r\n`);
    if ((await d.line()) !== 'STARTTLS') return false;
    d.write('220 2.0.0 Ready to start TLS\r\n');
    return true;
  },
  async imap(d, refuse) {
    d.write('* OK [CAPABILITY IMAP4rev1 STARTTLS LOGINDISABLED] ready\r\n');
    if ((await d.line()) !== 'a1 STARTTLS') return false;
    if (refuse) {
      d.write('a1 NO STARTTLS is disabled\r\n');
      return false;
    }
    d.write('* CAPABILITY IMAP4rev1 STARTTLS\r\na1 OK Begin TLS negotiation now\r\n');
    return true;
  },
  async pop3(d) {
    d.write('+OK POP3 ready\r\n');
    if ((await d.line()) !== 'STLS') return false;
    d.write('+OK Begin TLS negotiation\r\n');
    return true;
  },
  async ftp(d) {
    d.write('220-Welcome to the test FTP server\r\n220 Ready\r\n');
    if ((await d.line()) !== 'AUTH TLS') return false;
    d.write('234 AUTH TLS successful\r\n');
    return true;
  },
  async ldap(d, refuse) {
    const head = await d.bytes(2);
    const request = await d.bytes(head[1]!);
    if (head[0] !== 0x30 || !request.includes(Buffer.from('1.3.6.1.4.1.1466.20037'))) return false;
    d.write(refuse ? ldapResponse(53, 'TLS is not configured') : ldapResponse(0));
    return !refuse;
  },
  async xmpp(d, refuse, seen) {
    const stream = await d.until(/<stream:stream\b[^>]*>/);
    seen.to = /\bto='([^']*)'/.exec(stream)?.[1];
    const starttls = refuse ? '' : "<starttls xmlns='urn:ietf:params:xml:ns:xmpp-tls'><required/></starttls>";
    d.write(
      `<?xml version='1.0'?><stream:stream from='${seen.to}' id='s1' xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' version='1.0'>` +
        `<stream:features>${starttls}<mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>PLAIN</mechanism></mechanisms></stream:features>`,
    );
    await d.until(/<starttls\b[^>]*\/>/);
    d.write("<proceed xmlns='urn:ietf:params:xml:ns:xmpp-tls'/>");
    return true;
  },
  async postgres(d, refuse) {
    const req = await d.bytes(8);
    if (req.readInt32BE(0) !== 8 || req.readInt32BE(4) !== 80_877_103) return false;
    d.write(refuse ? 'N' : 'S');
    return !refuse;
  },
  async mysql(d, refuse) {
    d.write(mysqlGreeting(!refuse));
    if (refuse) return false;
    const head = await d.bytes(4);
    const body = await d.bytes(head.readUIntLE(0, 3));
    // SSLRequest: sequence 1, CLIENT_SSL set.
    return head[3] === 1 && (body.readUInt32LE(0) & 0x0800) !== 0;
  },
};

interface FakeStartTls {
  port: number;
  connections: number;
  upgrades: number;
  /** Most connections open at once. */
  maxOpen: number;
  seen: { to?: string };
}

function startTlsServer(kind: StartTlsKind, refuse = false): Promise<FakeStartTls> {
  return new Promise((resolve) => {
    const live = new Set<net.Socket>();
    const fake: FakeStartTls = { port: 0, connections: 0, upgrades: 0, maxOpen: 0, seen: {} };
    const server = net.createServer((sock) => {
      fake.connections++;
      live.add(sock);
      fake.maxOpen = Math.max(fake.maxOpen, live.size);
      sock.on('close', () => live.delete(sock));
      sock.on('error', () => {});
      const d = new Dialog(sock);
      SCRIPTS[kind](d, refuse, fake.seen).then(
        (upgrade) => {
          if (!upgrade) return void sock.end();
          d.detach();
          fake.upgrades++;
          const secure = new tls.TLSSocket(sock, { isServer: true, secureContext: mailContext });
          live.delete(sock);
          live.add(secure);
          secure.on('close', () => live.delete(secure));
          secure.on('error', () => {});
        },
        () => sock.destroy(),
      );
    });
    open.push({
      close: () =>
        new Promise<void>((done) => {
          for (const s of live) s.destroy();
          server.close(() => done());
        }),
    });
    server.listen(0, '127.0.0.1', () => {
      fake.port = (server.address() as AddressInfo).port;
      resolve(fake);
    });
  });
}

describe('STARTTLS endpoints', () => {
  const KINDS: StartTlsKind[] = ['smtp', 'imap', 'pop3', 'ftp', 'ldap', 'xmpp', 'postgres', 'mysql'];

  it.each(KINDS)('scans %s after the protocol upgrade', async (kind) => {
    const s = await startTlsServer(kind);
    const r = await scan(s.port, kind);
    expect(r).toMatchObject({ ok: true, error: null, address: '127.0.0.1', protocol: 'TLSv1.3', trusted: true, trustSource: 'internal', hostnameMatch: true, hsts: null });
    expect(r.chain.map((c) => c.commonName)).toEqual(['mail.acme.test', 'Opsvorn STARTTLS Issuing CA', 'Opsvorn STARTTLS Root']);
    expect(r.sentChain).toEqual([r.chain[0]!.fingerprint256, r.chain[1]!.fingerprint256]);
    expect(r.protocols).toEqual({ TLSv1: false, 'TLSv1.1': false, 'TLSv1.2': true, 'TLSv1.3': true });
    expect(r.ciphers.forwardSecrecy).toBe(true);
    expect(r.grade).toMatch(/^A/);
    expect(failing(r)).toEqual([]);
    expect(r.gradeItems.some((i) => i.id === 'hsts')).toBe(false);
    // Every probe (legacy versions, the as-sent chain, cipher categories) negotiated the upgrade too…
    expect(s.connections).toBeGreaterThanOrEqual(6);
    expect(s.upgrades).toBe(s.connections);
    // …at most three at a time, besides a closing connection or two.
    expect(s.maxOpen).toBeLessThanOrEqual(5);
  });

  it('announces the endpoint name in the XMPP stream header', async () => {
    const s = await startTlsServer('xmpp');
    const r = await scanEndpoint({ host: 'chat.acme.test', servername: 'mail.acme.test', port: s.port, address: '127.0.0.1', kind: 'xmpp' }, OPTIONS);
    expect(r.ok).toBe(true);
    expect(s.seen.to).toBe('mail.acme.test');
  });

  it.each<[StartTlsKind, string]>([
    ['smtp', 'The SMTP server does not offer STARTTLS'],
    ['imap', 'The IMAP server refused STARTTLS: a1 NO STARTTLS is disabled'],
    ['ldap', 'The LDAP server refused StartTLS: unwillingToPerform (53), TLS is not configured'],
    ['xmpp', 'The XMPP server for mail.acme.test does not offer STARTTLS'],
    ['postgres', 'The PostgreSQL server does not accept SSL connections (ssl = off)'],
    ['mysql', 'The MySQL server (8.0.36) does not support SSL'],
  ])('explains a %s server that does not upgrade', async (kind, message) => {
    const s = await startTlsServer(kind, true);
    const r = await scan(s.port, kind);
    expect(r).toMatchObject({ ok: false, error: message, grade: null, chain: [] });
    // No probes after a refusal.
    expect(s.connections).toBe(1);
  });

  it('recognizes a different protocol on the port', async () => {
    const s = await startTlsServer('smtp');
    const r = await scan(s.port, 'imap');
    expect(r.ok).toBe(false);
    expect(r.error).toBe('Not an IMAP server: it answered “220 mail.acme.test ESMTP ready”');
  });

  it('suggests STARTTLS when a plain-text server is scanned as TLS', async () => {
    const s = await startTlsServer('smtp');
    const r = await scan(s.port, 'tls');
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^Not a TLS endpoint .*choose that endpoint type$/);
  });

  it('times out on a server that never speaks', async () => {
    const held = new Set<net.Socket>();
    const silent = net.createServer((sock) => {
      held.add(sock);
      sock.on('error', () => {});
    });
    await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
    open.push({
      close: () =>
        new Promise<void>((done) => {
          for (const s of held) s.destroy();
          silent.close(() => done());
        }),
    });
    const started = Date.now();
    const r = await scan((silent.address() as AddressInfo).port, 'smtp', 'mail.acme.test', { timeoutMs: 600 });
    expect(r).toMatchObject({ ok: false, error: 'Timed out after 1s' });
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

// ------------------------------------------------------------------------- AIA and CRL over HTTP

const files = new Map<string, Buffer | string>();
let base = '';
beforeEach(() => clearCrlCache());

async function pki() {
  if (base) return;
  const server = http.createServer((req, res) => {
    const body = files.get(req.url ?? '');
    if (body === undefined) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  open.push({ close: () => new Promise<void>((done) => server.close(() => done())) });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function https(cert: MintedCert, chain: MintedCert[] = [issuing]) {
  const s = await tlsServer({ key: cert.key, cert: chainOf(cert, ...chain) });
  open.push(s);
  return s.port;
}

describe('AIA chain repair', () => {
  it('downloads the missing intermediate and grades the chain B', async () => {
    await pki();
    files.set('/issuing.cer', issuing.x509.raw);
    const leaf = mintCert(issuing, { cn: 'shop.acme.test', caIssuersUrl: `${base}/issuing.cer` });
    const r = await scan(await https(leaf, []), 'https', 'shop.acme.test', { aiaFetch: true });
    expect(r).toMatchObject({ ok: true, trusted: false, trustError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', chainIssues: ['incomplete'], grade: 'B' });
    expect(r.aia).toMatchObject({ url: `${base}/issuing.cer`, completes: true, root: 'Opsvorn STARTTLS Root', error: null });
    expect(r.aia!.fetched.map((c) => c.commonName)).toEqual(['Opsvorn STARTTLS Issuing CA']);
    const trust = r.gradeItems.find((i) => i.id === 'trust')!;
    expect(trust).toMatchObject({ status: 'fail', cap: 'B', issue: 'Intermediate missing' });
    expect(trust.detail).toContain(`Opsvorn downloaded it from the AIA URL ${base}/issuing.cer`);
  });

  it('accepts PEM and follows several levels', async () => {
    await pki();
    const second = mintCert(issuing, { cn: 'Opsvorn STARTTLS Sub CA', o: 'Opsvorn Test', ca: true, caIssuersUrl: `${base}/issuing.pem` });
    files.set('/issuing.pem', issuing.cert);
    files.set('/sub.der', second.x509.raw);
    const leaf = mintCert(second, { cn: 'deep.acme.test', caIssuersUrl: `${base}/sub.der` });
    const r = await scan(await https(leaf, []), 'https', 'deep.acme.test', { aiaFetch: true });
    expect(r.aia).toMatchObject({ completes: true, error: null });
    expect(r.aia!.fetched.map((c) => c.commonName)).toEqual(['Opsvorn STARTTLS Sub CA', 'Opsvorn STARTTLS Issuing CA']);
    expect(r.grade).toBe('B');
  });

  it('grades F when the AIA URL does not repair the chain', async () => {
    await pki();
    const leaf = mintCert(issuing, { cn: 'api.acme.test', caIssuersUrl: `${base}/missing.cer` });
    const r = await scan(await https(leaf, []), 'https', 'api.acme.test', { aiaFetch: true });
    expect(r.aia).toMatchObject({ completes: false, root: null, fetched: [] });
    expect(r.aia!.error).toContain('404');
    expect(r.grade).toBe('F');
    expect(r.gradeItems.find((i) => i.id === 'trust')!.detail).toContain('the AIA URL does not repair the chain');
  });

  it('leaves complete chains alone', async () => {
    await pki();
    const leaf = mintCert(issuing, { cn: 'ok.acme.test', caIssuersUrl: `${base}/never.cer` });
    const r = await scan(await https(leaf), 'https', 'ok.acme.test', { aiaFetch: true });
    expect(r.trusted).toBe(true);
    expect(r.aia).toBeUndefined();
  });
});

describe('CRL revocation', () => {
  it('finds a revoked certificate in a verified CRL', async () => {
    await pki();
    const leaf = mintCert(issuing, { cn: 'revoked.acme.test', crlUrl: `${base}/issuing.crl` });
    const revokedAt = Date.now() - 2 * DAY_MS;
    files.set('/issuing.crl', mintCrl(issuing, [{ serial: 'ab12' }, { serial: leaf.x509.serialNumber, revokedAt, reason: 1 }]));
    const r = await scan(await https(leaf), 'https', 'revoked.acme.test', { crlFetch: true, ocspFetch: true });
    expect(r.ocsp.status).toBeNull();
    expect(r.crl).toMatchObject({ url: `${base}/issuing.crl`, status: 'revoked', verified: true, error: null, revocationReason: 'keyCompromise' });
    expect(Math.abs(r.crl!.revokedAt! - revokedAt)).toBeLessThan(1000);
    expect(r.grade).toBe('F');
    expect(r.gradeItems.find((i) => i.id === 'revocation')).toMatchObject({ status: 'fail', cap: 'F', issue: 'Revoked' });
  });

  it('passes a certificate the CRL does not list', async () => {
    await pki();
    const leaf = mintCert(issuing, { cn: 'good.acme.test', crlUrl: `${base}/good.crl` });
    files.set('/good.crl', mintCrl(issuing, [{ serial: 'ab12' }]));
    const r = await scan(await https(leaf), 'https', 'good.acme.test', { crlFetch: true });
    expect(r.crl).toMatchObject({ status: 'good', verified: true, error: null, revokedAt: null });
    expect(r.crl!.nextUpdate).toBeGreaterThan(Date.now());
    expect(r.gradeItems.find((i) => i.id === 'revocation')).toMatchObject({ status: 'pass', detail: 'Not revoked (certificate revocation list).' });
    expect(failing(r)).toEqual([]);
  });

  it('accepts a PEM CRL but flags one past its next update', async () => {
    await pki();
    const leaf = mintCert(issuing, { cn: 'stale.acme.test', crlUrl: `${base}/stale.crl` });
    const der = mintCrl(issuing, [], { thisUpdate: Date.now() - 10 * DAY_MS, nextUpdate: Date.now() - 3 * DAY_MS });
    files.set('/stale.crl', `-----BEGIN X509 CRL-----\n${der.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END X509 CRL-----\n`);
    const r = await scan(await https(leaf), 'https', 'stale.acme.test', { crlFetch: true });
    expect(r.crl).toMatchObject({ status: 'good', verified: true });
    expect(r.crl!.error).toMatch(/^the CRL is out of date: its next update was due \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    expect(r.gradeItems.find((i) => i.id === 'revocation')!.detail).toContain('out of date');
  });

  it('rejects a CRL with a forged signature', async () => {
    await pki();
    // Same name as the issuing CA, different key.
    const forger = mintCert(root, { cn: 'Opsvorn STARTTLS Issuing CA', o: 'Opsvorn Test', ca: true });
    const leaf = mintCert(issuing, { cn: 'forged.acme.test', crlUrl: `${base}/forged.crl` });
    files.set('/forged.crl', mintCrl(forger, [{ serial: leaf.x509.serialNumber, reason: 1 }]));
    const r = await scan(await https(leaf), 'https', 'forged.acme.test', { crlFetch: true });
    expect(r.crl).toMatchObject({ status: null, verified: false, error: 'the CRL signature does not match the issuer certificate' });
    expect(r.gradeItems.find((i) => i.id === 'revocation')).toMatchObject({ status: 'info' });
    expect(r.grade).toMatch(/^A/);
  });

  it('reports an unreachable CRL and caches the answer', async () => {
    await pki();
    const leaf = mintCert(issuing, { cn: 'gone.acme.test', crlUrl: `${base}/gone.crl` });
    const port = await https(leaf);
    const a = await scan(port, 'https', 'gone.acme.test', { crlFetch: true });
    expect(a.crl).toMatchObject({ status: null, verified: false });
    expect(a.crl!.error).toMatch(/^downloading the CRL failed: .*404/);
    expect(a.gradeItems.find((i) => i.id === 'revocation')!.detail).toContain('Revocation status could not be determined');
    // Published afterwards, but the failure is cached for a while.
    files.set('/gone.crl', mintCrl(issuing, []));
    const b = await scan(port, 'https', 'gone.acme.test', { crlFetch: true });
    expect(b.crl!.status).toBeNull();
    clearCrlCache();
    const c = await scan(port, 'https', 'gone.acme.test', { crlFetch: true });
    expect(c.crl!.status).toBe('good');
  });
});

// ------------------------------------------------------------------------- import and discovery

describe('STARTTLS import schemes', () => {
  it('maps URL schemes to probe kinds and default ports', () => {
    const { entries, errors } = parseImportText(
      ['smtp://mail.acme.test', 'smtp://mail.acme.test:465', 'imaps://mail.acme.test', 'imap://mail.acme.test', 'ldap://dir.acme.test', 'postgresql://db.acme.test', 'mysql://db.acme.test:3307', 'xmpp://chat.acme.test', 'gopher://old.acme.test'].join('\n'),
    );
    expect(entries.map((e) => [e.host, e.port, e.kind])).toEqual([
      ['mail.acme.test', 587, 'smtp'],
      ['mail.acme.test', 465, 'tls'],
      ['mail.acme.test', 993, 'tls'],
      ['mail.acme.test', 143, 'imap'],
      ['dir.acme.test', 389, 'ldap'],
      ['db.acme.test', 5432, 'postgres'],
      ['db.acme.test', 3307, 'mysql'],
      ['chat.acme.test', 5222, 'xmpp'],
    ]);
    expect(errors).toEqual([{ line: 9, text: 'gopher://old.acme.test', error: 'gopher:// has no TLS' }]);
  });
});

describe('protocol monitor discovery', () => {
  const target = (type: string, config: Record<string, unknown>) => monitorTargets({ type, config: { host: 'svc.acme.test', ...config } }).map((t) => `${t.kind}:${t.port}`);

  it('scans implicit TLS as TLS and upgrades with the protocol', () => {
    expect(target('smtp', {})).toEqual(['smtp:587']);
    expect(target('smtp', { security: 'tls' })).toEqual(['tls:465']);
    expect(target('smtp', { security: 'none' })).toEqual([]);
    expect(target('imap', {})).toEqual(['tls:993']);
    expect(target('imap', { security: 'starttls' })).toEqual(['imap:143']);
    expect(target('pop3', { security: 'starttls', port: 1110 })).toEqual(['pop3:1110']);
    expect(target('ftp', { security: 'explicit' })).toEqual(['ftp:21']);
    expect(target('ftp', { security: 'implicit' })).toEqual(['tls:990']);
    expect(target('ftp', {})).toEqual([]);
    expect(target('ldap', { security: 'starttls' })).toEqual(['ldap:389']);
    expect(target('ldap', { security: 'ldaps' })).toEqual(['tls:636']);
    expect(target('postgres', { ssl: 'verify' })).toEqual(['postgres:5432']);
    expect(target('postgres', { ssl: 'require' })).toEqual([]);
    expect(target('mysql', { tls: true })).toEqual(['mysql:3306']);
    expect(target('redis', { tls: true })).toEqual(['tls:6379']);
    expect(target('mqtt', { tls: true })).toEqual(['tls:8883']);
    expect(target('mqtt', {})).toEqual([]);
  });

  it('skips monitors that ignore certificate errors', () => {
    expect(target('smtp', { security: 'starttls', ignoreTls: true })).toEqual([]);
    expect(target('mysql', { tls: true, ignoreTls: true })).toEqual([]);
  });

  it('follows wss:// WebSocket monitors', () => {
    expect(monitorTargets({ type: 'websocket', config: { url: 'wss://ws.acme.test/feed' } })).toEqual([{ host: 'ws.acme.test', port: 443, servername: '', kind: 'https' }]);
    expect(monitorTargets({ type: 'websocket', config: { url: 'ws://ws.acme.test/feed' } })).toEqual([]);
  });
});
