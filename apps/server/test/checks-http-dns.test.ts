// HTTP transport options (proxies, mutual TLS, OAuth2, redirects, body encoding) and DNS over every transport,
// end to end against the in-process fakes in checks-fakes-net.ts.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeMessage, DnsError, encodeQuery, reverseName } from '../src/checks/dnswire';
import { clearOAuthTokenCache, encodeBody } from '../src/checks/http';
import { runCheck, validateConfig, type RunOutcome } from '../src/checks/index';
import { parseResolver } from '../src/checks/network';
import type { MonitorType } from '../src/shared/types';
import { closedPort, pki } from './checks-fakes';
import { DNS_FAKE_RECORDS, fakeDns, fakeHttp, fakeHttpProxy, fakeOAuth, fakeSocks5 } from './checks-fakes-net';

const open: Array<{ close(): Promise<void> }> = [];

async function use<T extends { close(): Promise<void> }>(pending: Promise<T>): Promise<T> {
  const fake = await pending;
  open.push(fake);
  return fake;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close().catch(() => undefined)));
});

const run = (type: MonitorType, config: Record<string, unknown>, timeoutMs = 3000) => runCheck(type, config, { timeoutMs });
const facts = (o: RunOutcome): Record<string, string> => Object.fromEntries((o.details?.facts ?? []).map((f) => [f.label, f.value]));

function expectUp(o: RunOutcome, message?: RegExp): void {
  expect({ status: o.status, message: o.message }).toMatchObject({ status: 'up' });
  if (message) expect(o.message).toMatch(message);
}

function expectDown(o: RunOutcome, message: RegExp): void {
  expect({ status: o.status, message: o.message }).toMatchObject({ status: 'down' });
  expect(o.message).toMatch(message);
}

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

describe('http config validation', () => {
  it('rejects bad proxy, client certificate, redirect and OAuth2 settings', () => {
    const url = 'https://api.example.test/health';
    expect(validateConfig('http', { url, proxy: { url: 'ftp://proxy.internal:21' } })).toEqual({ ok: false, error: 'proxy.url: Proxy must be an http://, https:// or socks5:// URL' });
    expect(validateConfig('http', { url, mtls: { cert: 'not pem', key: 'not pem' } })).toEqual({ ok: false, error: 'mtls: Client certificate and key must be PEM' });
    expect(validateConfig('http', { url, maxRedirects: 21 }).ok).toBe(false);
    expect(validateConfig('http', { url, bodyEncoding: 'yaml' }).ok).toBe(false);
    expect(validateConfig('http', { url, oauth2: { tokenUrl: 'not a url', clientId: 'opsvorn', clientSecret: 'x' } }).ok).toBe(false);
    const ok = validateConfig('http', {
      url,
      maxRedirects: 3,
      bodyEncoding: 'form',
      proxy: { url: 'socks5://proxy.internal:1080', username: 'ops' },
      oauth2: { tokenUrl: 'https://auth.example.test/token', clientId: 'opsvorn', clientSecret: 'x', authStyle: 'basic' },
    });
    expect(ok.ok).toBe(true);
  });
});

describe('http redirects and bodies', () => {
  it('follows redirects, counts them and stops at the limit', async () => {
    const origin = await use(fakeHttp());
    const o = await run('http', { url: `${origin.url}/redirect?to=/landing` });
    expectUp(o, /^200 OK in \d+ms$/);
    expect(facts(o).Redirects).toBe('1');
    expect(o.details?.url).toBe(`${origin.url}/landing`);
    expectDown(await run('http', { url: `${origin.url}/loop`, maxRedirects: 3 }), /^Too many redirects \(>3\)$/);
    expect(origin.requests.filter((r) => r.url === '/loop')).toHaveLength(4);
    expectDown(await run('http', { url: `${origin.url}/redirect?to=/landing`, maxRedirects: 0 }), /^Unexpected status 302 \(expected 200-299\)$/);
    expectDown(await run('http', { url: `${origin.url}/redirect?to=/landing`, followRedirects: false }), /^Unexpected status 302/);
    expectUp(await run('http', { url: `${origin.url}/redirect?to=/landing`, followRedirects: false, expectedStatus: '301-302' }));
  });

  it('switches POST to GET on 303 and keeps method and body on 307', async () => {
    const origin = await use(fakeHttp());
    expectUp(await run('http', { url: `${origin.url}/redirect?to=/after&code=303`, method: 'POST', body: '{"a":1}' }));
    expect(origin.requests.map((r) => `${r.method} ${r.url} ${r.body}`)).toEqual(['POST /redirect?to=/after&code=303 {"a":1}', 'GET /after ']);
    expectUp(await run('http', { url: `${origin.url}/redirect?to=/after&code=307`, method: 'POST', body: '{"a":1}' }));
    expect(origin.requests[3]).toMatchObject({ method: 'POST', url: '/after', body: '{"a":1}' });
  });

  it('drops credentials when a redirect leaves the origin', async () => {
    const a = await use(fakeHttp());
    const b = await use(fakeHttp());
    const headers = { Authorization: 'Bearer abc', Cookie: 'sid=1', 'X-Team': 'checks' };
    expectUp(await run('http', { url: `${a.url}/redirect?to=${encodeURIComponent(`${b.url}/landing`)}`, headers }));
    expect(a.requests[0]!.headers).toMatchObject({ authorization: 'Bearer abc', cookie: 'sid=1' });
    expect(b.requests[0]!.headers).not.toHaveProperty('authorization');
    expect(b.requests[0]!.headers).not.toHaveProperty('cookie');
    expect(b.requests[0]!.headers['x-team']).toBe('checks');
    expectUp(await run('http', { url: `${a.url}/redirect?to=/landing`, basicAuth: { username: 'ops', password: 'pw' } }));
    expect(a.requests.at(-1)).toMatchObject({ url: '/landing', headers: { authorization: basic('ops', 'pw') } });
  });

  it('encodes the body and sets Content-Type from bodyEncoding', async () => {
    const origin = await use(fakeHttp());
    const post = (path: string, extra: Record<string, unknown>) => run('http', { url: `${origin.url}${path}`, method: 'POST', ...extra });
    expectUp(await post('/form', { body: '{"name":"opsvorn","n":2}', bodyEncoding: 'form' }));
    expectUp(await post('/xml', { body: '<ping/>', bodyEncoding: 'xml' }));
    expectUp(await post('/custom', { body: 'a=b', bodyEncoding: 'form', headers: { 'Content-Type': 'application/x-custom' } }));
    expectUp(await post('/sniffed', { body: '[1,2]' }));
    expectUp(await post('/text', { body: 'hello', bodyEncoding: 'text' }));
    expect(origin.requests.map((r) => [r.url, r.body, r.headers['content-type']])).toEqual([
      ['/form', 'name=opsvorn&n=2', 'application/x-www-form-urlencoded'],
      ['/xml', '<ping/>', 'application/xml'],
      ['/custom', 'a=b', 'application/x-custom'],
      ['/sniffed', '[1,2]', 'application/json'],
      ['/text', 'hello', 'text/plain; charset=utf-8'],
    ]);
    expect(encodeBody({ body: '{"a":{"b":1}}', bodyEncoding: 'form' }, {})).toBe('a=%7B%22b%22%3A1%7D');
    expect(encodeBody({ body: '{not json', bodyEncoding: 'form' }, {})).toBe('{not json');
  });

  it('enforces the deadline on a slow response', async () => {
    const origin = await use(fakeHttp());
    expectDown(await run('http', { url: `${origin.url}/slow?ms=2000` }, 400), /^Timeout after 400ms$/);
  });
});

describe('http proxies', () => {
  it('sends plain http through a forward proxy with credentials', async () => {
    const origin = await use(fakeHttp());
    const proxy = await use(fakeHttpProxy({ user: 'ops', password: 'pa:ss' }));
    const o = await run('http', { url: `${origin.url}/via-proxy`, proxy: { url: proxy.url.replace('http://', 'http://ops:pa%3Ass@') } });
    expectUp(o);
    expect(proxy.seen).toEqual([{ kind: 'forward', target: `${origin.url}/via-proxy`, auth: basic('ops', 'pa:ss') }]);
    expect(o.details?.headers?.['x-proxied-by']).toBe('opsvorn-fake-proxy');
    expect(origin.requests[0]!.headers.via).toBe('1.1 opsvorn-fake-proxy');
    expect(facts(o).Proxy).toBe(proxy.url);
    const denied = await run('http', { url: `${origin.url}/via-proxy`, proxy: { url: proxy.url, username: 'ops', password: 'wrong' } });
    expectDown(denied, /^Unexpected status 407 \(expected 200-299\)$/);
    expectDown(await run('http', { url: `${origin.url}/x`, proxy: { url: `http://127.0.0.1:${await closedPort()}` } }), /ECONNREFUSED/);
  });

  it('tunnels https through CONNECT and explains a refused tunnel', async () => {
    const origin = await use(fakeHttp({ tls: pki().server }));
    const proxy = await use(fakeHttpProxy());
    const o = await run('http', { url: `${origin.url}/secure`, proxy: { url: proxy.url }, ignoreTls: true });
    expectUp(o);
    expect(proxy.seen).toEqual([{ kind: 'connect', target: `127.0.0.1:${origin.port}` }]);
    expect(o.details?.cert).toMatchObject({ subject: 'localhost', authorized: false });
    expect(origin.requests[0]!.url).toBe('/secure');
    const locked = await use(fakeHttpProxy({ user: 'ops', password: 'secret' }));
    expectDown(await run('http', { url: `${origin.url}/secure`, proxy: { url: locked.url }, ignoreTls: true }), /^Proxy refused the tunnel: 407 Proxy Authentication Required$/);
    expectUp(await run('http', { url: `${origin.url}/secure`, proxy: { url: locked.url, username: 'ops', password: 'secret' }, ignoreTls: true }));
    expect(locked.seen.at(-1)).toMatchObject({ kind: 'connect', auth: basic('ops', 'secret') });
    const refusing = await use(fakeHttpProxy({ refuseConnect: 403 }));
    expectDown(await run('http', { url: `${origin.url}/secure`, proxy: { url: refusing.url }, ignoreTls: true }), /^Proxy refused the tunnel: 403 Forbidden$/);
    // Without ignoreTls the origin certificate (issued by the test CA) is not trusted through the tunnel either.
    expectDown(await run('http', { url: `${origin.url}/secure`, proxy: { url: proxy.url } }), /certificate/i);
  });

  it('tunnels http and https through SOCKS5 with username and password', async () => {
    const origin = await use(fakeHttp());
    const secure = await use(fakeHttp({ tls: pki().server }));
    const socks = await use(fakeSocks5({ user: 'ops', password: 'secret' }));
    const o = await run('http', { url: `${origin.url}/socks`, proxy: { url: socks.url, username: 'ops', password: 'secret' } });
    expectUp(o);
    expect(facts(o).Proxy).toBe(socks.url);
    expectUp(await run('http', { url: `${secure.url}/socks`, proxy: { url: socks.url.replace('socks5://', 'socks5://ops:secret@') }, ignoreTls: true }));
    expect(socks.seen).toEqual([
      { kind: 'socks', target: `127.0.0.1:${origin.port}`, auth: 'ops:secret' },
      { kind: 'socks', target: `127.0.0.1:${secure.port}`, auth: 'ops:secret' },
    ]);
    expect(secure.requests[0]!.url).toBe('/socks');
    expectDown(await run('http', { url: `${origin.url}/socks`, proxy: { url: socks.url, username: 'ops', password: 'nope' } }), /^SOCKS proxy rejected the username or password$/);
    expectDown(await run('http', { url: `${origin.url}/socks`, proxy: { url: socks.url } }), /^SOCKS proxy accepts none of the offered authentication methods$/);
    const failing = await use(fakeSocks5({ reply: 5 }));
    expectDown(await run('http', { url: `${origin.url}/socks`, proxy: { url: failing.url } }), new RegExp(`^SOCKS proxy could not connect to 127\\.0\\.0\\.1:${origin.port}: connection refused$`));
  });
});

describe('http mutual TLS', () => {
  it('presents a client certificate and explains a missing or mismatched one', async () => {
    const { ca, client, server } = pki();
    const origin = await use(fakeHttp({ tls: server, requireClientCert: true }));
    const o = await run('http', { url: `${origin.url}/whoami`, mtls: { cert: client.cert, key: client.key, ca: ca.cert } });
    expectUp(o, /^200 OK in \d+ms$/);
    expect(origin.requests[0]!.clientCert).toBe('opsvorn-client');
    expect(JSON.parse(o.details!.bodySnippet!)).toMatchObject({ clientCert: 'opsvorn-client' });
    expect(facts(o)['Client certificate']).toMatch(/^opsvorn-client, expires in 8\d day\(s\)$/);
    expect(o.details?.cert).toMatchObject({ subject: 'localhost', authorized: true });
    expectDown(await run('http', { url: `${origin.url}/whoami`, ignoreTls: true }), /^Server requires a client certificate \(mutual TLS\)$|^Server rejected the TLS handshake/);
    const mismatched = await run('http', { url: `${origin.url}/whoami`, mtls: { cert: client.cert, key: server.key, ca: ca.cert } });
    expectDown(mismatched, /^Client certificate and private key do not match$/);
    expect(facts(mismatched)['Client certificate']).toMatch(/^opsvorn-client/);
    expectDown(await run('http', { url: `${origin.url}/whoami`, mtls: { cert: '-----BEGIN CERTIFICATE-----\nnope\n-----END CERTIFICATE-----', key: client.key } }), /^Client certificate or key is not valid PEM$/);
  });
});

describe('http oauth2', () => {
  beforeEach(() => clearOAuthTokenCache());

  const oauthConfig = (fake: { apiUrl: string; tokenUrl: string }, extra: Record<string, unknown> = {}) => ({
    url: fake.apiUrl,
    oauth2: { tokenUrl: fake.tokenUrl, clientId: 'opsvorn-client', clientSecret: 's3cret!', ...extra },
  });

  it('fetches a client-credentials token once and reuses it', async () => {
    const auth = await use(fakeOAuth({ scope: 'checks.read' }));
    const cfg = oauthConfig(auth, { scope: 'checks.read', audience: 'https://api.example.test' });
    const first = await run('http', cfg);
    expectUp(first);
    expect(facts(first)['OAuth2 token']).toBe('fetched, expires in 60 min');
    const second = await run('http', cfg);
    expectUp(second);
    expect(facts(second)['OAuth2 token']).toBe('cached, expires in 60 min');
    expect(auth.tokenRequests).toEqual([{ auth: 'body', clientId: 'opsvorn-client', scope: 'checks.read', audience: 'https://api.example.test' }]);
    expect(JSON.parse(second.details!.bodySnippet!)).toMatchObject({ ok: true, token: expect.stringMatching(/^opsvorn-token-1-/) });
  });

  it('sends the client credentials with HTTP Basic when asked', async () => {
    const auth = await use(fakeOAuth({ clientId: 'svc:checks', clientSecret: 'p@ss word' }));
    expectUp(await run('http', { url: auth.apiUrl, oauth2: { tokenUrl: auth.tokenUrl, clientId: 'svc:checks', clientSecret: 'p@ss word', authStyle: 'basic' } }));
    expect(auth.tokenRequests).toEqual([{ auth: 'basic', clientId: 'svc:checks' }]);
  });

  it('fetches a new token when the API rejects the cached one or it is about to expire', async () => {
    const auth = await use(fakeOAuth());
    expectUp(await run('http', oauthConfig(auth)));
    auth.revokeAll();
    const o = await run('http', oauthConfig(auth));
    expectUp(o);
    expect(facts(o)['OAuth2 token']).toBe('fetched, expires in 60 min');
    expect(auth.rejected).toBe(1);
    expect(auth.tokenRequests).toHaveLength(2);

    const shortLived = await use(fakeOAuth({ expiresIn: 20 }));
    expectUp(await run('http', oauthConfig(shortLived)));
    expectUp(await run('http', oauthConfig(shortLived)));
    expect(shortLived.tokenRequests).toHaveLength(2);
  });

  it('explains token endpoint failures', async () => {
    const auth = await use(fakeOAuth({ scope: 'checks.read' }));
    expectDown(await run('http', oauthConfig(auth, { clientSecret: 'wrong' })), /^OAuth2 token request failed: HTTP 401 \(invalid_client: Client authentication failed\)$/);
    expectDown(await run('http', oauthConfig(auth, { scope: 'admin' })), /^OAuth2 token request failed: HTTP 400 \(invalid_scope: scope must be checks\.read\)$/);
    const empty = await use(fakeOAuth({ omitToken: true }));
    expectDown(await run('http', oauthConfig(empty)), /^OAuth2 token request failed: HTTP 200 \(no access_token in the response\)$/);
    expectDown(await run('http', oauthConfig(auth, { tokenUrl: `http://127.0.0.1:${await closedPort()}/token` })), /^OAuth2 token request failed: .*ECONNREFUSED/);
    expectDown(await run('http', { url: auth.apiUrl }), /^Unexpected status 401 \(expected 200-299\)$/);
  });
});

describe('dns wire format', () => {
  it('encodes a query with EDNS0 and the DO bit', () => {
    const q = encodeQuery(0x1234, 'Example.test.', 'TLSA', { dnssec: true });
    expect(q.readUInt16BE(0)).toBe(0x1234);
    expect(q.readUInt16BE(2)).toBe(0x0120);
    expect([q.readUInt16BE(4), q.readUInt16BE(6), q.readUInt16BE(8), q.readUInt16BE(10)]).toEqual([1, 0, 0, 1]);
    expect(q.subarray(12, 26)).toEqual(Buffer.from('\x07Example\x04test\x00', 'latin1'));
    expect([q.readUInt16BE(26), q.readUInt16BE(28)]).toEqual([52, 1]);
    expect(q.readUInt16BE(31)).toBe(41);
    expect(q.readUInt32BE(35) & 0x8000).toBe(0x8000);
    expect(encodeQuery(1, 'example.test', 'A').readUInt32BE(35) & 0x8000).toBe(0);
    expect(() => encodeQuery(1, `${'a'.repeat(64)}.test`, 'A')).toThrow(DnsError);
    expect(() => encodeQuery(1, 'example.test', 'WKS')).toThrow(/Unsupported record type WKS/);
  });

  it('decodes answers with name compression', () => {
    const question = Buffer.from('\x07example\x04test\x00\x00\x01\x00\x01', 'latin1');
    const answer = (ttl: number, ip: number[]) => Buffer.concat([Buffer.from([0xc0, 12, 0, 1, 0, 1]), Buffer.from([ttl >> 24, (ttl >> 16) & 255, (ttl >> 8) & 255, ttl & 255]), Buffer.from([0, 4, ...ip])]);
    const msg = decodeMessage(Buffer.concat([Buffer.from([0xab, 0xcd, 0x81, 0xa0, 0, 1, 0, 2, 0, 0, 0, 0]), question, answer(300, [192, 0, 2, 10]), answer(60, [192, 0, 2, 11])]));
    expect(msg).toMatchObject({ id: 0xabcd, rcode: 0, rcodeName: 'NOERROR', flags: { rd: true, ra: true, ad: true, tc: false, aa: false } });
    expect(msg.answers).toEqual([
      { name: 'example.test', type: 1, typeName: 'A', ttl: 300, data: '192.0.2.10' },
      { name: 'example.test', type: 1, typeName: 'A', ttl: 60, data: '192.0.2.11' },
    ]);
    expect(() => decodeMessage(Buffer.from([1, 2, 3]))).toThrow(/Truncated DNS response/);
    const loop = Buffer.concat([Buffer.from([0, 1, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0]), Buffer.from([0xc0, 12])]);
    expect(() => decodeMessage(loop)).toThrow(/compression loop/);
  });

  it('builds reverse names and parses resolver addresses', () => {
    expect(reverseName('192.0.2.10')).toBe('10.2.0.192.in-addr.arpa');
    expect(reverseName('2001:db8::1')).toBe(`1.0.0.0.${'0.'.repeat(20)}8.b.d.0.1.0.0.2.ip6.arpa`);
    expect(reverseName('example.test')).toBe('example.test');
    expect(parseResolver('1.1.1.1', 53)).toEqual({ host: '1.1.1.1', port: 53 });
    expect(parseResolver(' 9.9.9.9:5353 ', 53)).toEqual({ host: '9.9.9.9', port: 5353 });
    expect(parseResolver('[2606:4700::1111]:853', 53)).toEqual({ host: '2606:4700::1111', port: 853 });
    expect(parseResolver('2606:4700::1111', 53)).toEqual({ host: '2606:4700::1111', port: 53 });
  });
});

describe('dns checks', () => {
  const wire = (dns: { port: number }, hostname: string, recordType: string, extra: Record<string, unknown> = {}) =>
    run('dns', { hostname, recordType, transport: 'udp', resolver: `127.0.0.1:${dns.port}`, ...extra });

  it('resolves over UDP and reports resolver, transport, TTL and flags', async () => {
    const dns = await use(fakeDns());
    const o = await wire(dns, 'example.test', 'A');
    expectUp(o, /^2 A record\(s\) in \d+ms$/);
    expect(o.details?.records).toEqual(['192.0.2.10', '192.0.2.11']);
    expect(facts(o)).toMatchObject({ Resolver: `127.0.0.1:${dns.port}`, Transport: 'UDP', 'Response code': 'NOERROR', TTL: '60s', Flags: 'rd ra' });
    expect(dns.queries).toEqual([{ transport: 'udp', name: 'example.test', type: 1, dnssec: false }]);
    // The port can also come from its own field.
    expectUp(await run('dns', { hostname: 'example.test', recordType: 'AAAA', transport: 'udp', resolver: '127.0.0.1', port: dns.port }), /^1 AAAA record/);
  });

  it('decodes every record type the fake serves', async () => {
    const dns = await use(fakeDns());
    const records = async (name: string, type: string) => (await wire(dns, name, type)).details?.records;
    const tlsa = DNS_FAKE_RECORDS.find((r) => r.type === 'TLSA')!.value;
    const ds = DNS_FAKE_RECORDS.find((r) => r.type === 'DS')!.value;
    expect(await records('example.test', 'AAAA')).toEqual(['2001:db8::10']);
    expect(await records('example.test', 'MX')).toEqual(['10 mail.example.test']);
    expect(await records('example.test', 'TXT')).toEqual(['v=spf1 include:_spf.example.test -all']);
    expect(await records('example.test', 'NS')).toEqual(['ns1.example.test']);
    expect(await records('example.test', 'CAA')).toEqual(['0 issue "letsencrypt.org"']);
    expect(await records('example.test', 'SOA')).toEqual(['ns1.example.test hostmaster.example.test 2026121401 7200 900 1209600 300']);
    expect(await records('example.test', 'DS')).toEqual([ds]);
    expect(await records('_sip._tcp.example.test', 'SRV')).toEqual(['10 60 5060 sip.example.test']);
    expect(await records('_443._tcp.example.test', 'TLSA')).toEqual([tlsa]);
    expect(await records('192.0.2.10', 'PTR')).toEqual(['example.test']);
    expect(dns.queries.at(-1)?.name).toBe('10.2.0.192.in-addr.arpa');
    const big = await records('big.example.test', 'TXT');
    expect(big?.[0]).toBe(`k=${'v'.repeat(400)}`);
    expect((await wire(dns, 'example.test', 'ANY')).details?.records?.length).toBeGreaterThanOrEqual(9);
  });

  it('follows a CNAME chain and reports it', async () => {
    const dns = await use(fakeDns());
    const o = await wire(dns, 'www.example.test', 'A', { expected: '192.0.2.11' });
    expectUp(o);
    expect(o.details?.records).toEqual(['192.0.2.10', '192.0.2.11']);
    expect(facts(o)['CNAME chain']).toBe('www.example.test → edge.example.test, edge.example.test → example.test');
    const cname = await wire(dns, 'www.example.test', 'CNAME');
    expect(cname.details?.records).toEqual(['edge.example.test']);
    expect(facts(cname)['CNAME chain']).toBeUndefined();
  });

  it('retries over TCP when the UDP answer is truncated, and speaks TCP directly', async () => {
    const dns = await use(fakeDns({ truncateUdp: true }));
    const o = await wire(dns, 'big.example.test', 'TXT');
    expectUp(o, /^1 TXT record/);
    expect(facts(o).Transport).toBe('UDP (truncated, retried over TCP)');
    expect(dns.queries.map((q) => q.transport)).toEqual(['udp', 'tcp']);
    const tcp = await run('dns', { hostname: 'example.test', recordType: 'MX', transport: 'tcp', resolver: `127.0.0.1:${dns.port}` });
    expectUp(tcp);
    expect(facts(tcp).Transport).toBe('TCP');
    expect(dns.queries.at(-1)?.transport).toBe('tcp');
  });

  it('resolves over DNS-over-HTTPS and explains a broken DoH endpoint', async () => {
    const dns = await use(fakeDns());
    const o = await run('dns', { hostname: 'example.test', recordType: 'A', transport: 'doh', dohUrl: dns.dohUrl });
    expectUp(o, /^2 A record\(s\)/);
    expect(facts(o)).toMatchObject({ Resolver: dns.dohUrl, Transport: 'DNS-over-HTTPS' });
    expect(dns.queries).toEqual([{ transport: 'doh', name: 'example.test', type: 1, dnssec: false, method: 'POST' }]);
    const down = await use(fakeDns({ dohStatus: 503 }));
    expectDown(await run('dns', { hostname: 'example.test', recordType: 'A', transport: 'doh', dohUrl: down.dohUrl }), /^DoH server returned HTTP 503$/);
    const html = await use(fakeDns({ dohContentType: 'text/html' }));
    expectDown(await run('dns', { hostname: 'example.test', recordType: 'A', transport: 'doh', dohUrl: html.dohUrl }), /^DoH server answered with text\/html \(expected application\/dns-message\)$/);
    expect(validateConfig('dns', { hostname: 'example.test', recordType: 'A', transport: 'doh' })).toEqual({ ok: false, error: 'dohUrl: DNS-over-HTTPS needs a resolver URL' });
  });

  it('requires the AD flag when DNSSEC is on', async () => {
    const signed = await use(fakeDns({ validated: true }));
    const o = await wire(signed, 'example.test', 'A', { dnssec: true });
    expectUp(o, /^2 A record\(s\) in \d+ms, DNSSEC validated$/);
    expect(facts(o).DNSSEC).toBe('validated (AD), 1 RRSIG');
    expect(signed.queries[0]!.dnssec).toBe(true);
    const plain = await use(fakeDns());
    const unsigned = await wire(plain, 'example.test', 'A', { dnssec: true });
    expectDown(unsigned, /^Answer is not DNSSEC-validated \(the resolver did not set the AD flag\)$/);
    expect(facts(unsigned).DNSSEC).toBe('not validated');
    // DNSSEC forces the wire path even when the transport is left on system.
    expectUp(await run('dns', { hostname: 'example.test', recordType: 'A', dnssec: true, resolver: `127.0.0.1:${signed.port}` }), /DNSSEC validated$/);
  });

  it('reports NXDOMAIN, SERVFAIL, REFUSED, empty answers and missing expected values', async () => {
    const dns = await use(fakeDns());
    expectDown(await wire(dns, 'missing.example.test', 'A'), /^NXDOMAIN: missing\.example\.test does not exist$/);
    expectDown(await wire(dns, 'example.test', 'SRV'), /^No SRV records for example\.test$/);
    expectDown(await wire(dns, 'example.test', 'A', { expected: '192.0.2.10, 192.0.2.99' }), /^Expected A record\(s\) missing: 192\.0\.2\.99$/);
    expectUp(await wire(dns, 'example.test', 'MX', { expected: 'mail.example.test.' }));
    const servfail = await use(fakeDns({ servfail: true }));
    expectDown(await wire(servfail, 'example.test', 'A'), /^Resolver answered SERVFAIL$/);
    const refused = await use(fakeDns({ refused: true }));
    expectDown(await wire(refused, 'example.test', 'A'), /^Resolver answered REFUSED$/);
  });

  it('times out on a silent resolver and fails over to the next one', async () => {
    const silent = await use(fakeDns({ silentUdp: true }));
    expectDown(await run('dns', { hostname: 'example.test', recordType: 'A', transport: 'udp', resolver: `127.0.0.1:${silent.port}` }, 800), /^No reply from 127\.0\.0\.1:\d+ within \d+ms$/);
    const good = await use(fakeDns());
    const o = await run('dns', { hostname: 'example.test', recordType: 'A', transport: 'udp', resolver: `127.0.0.1:${silent.port}, 127.0.0.1:${good.port}` }, 2000);
    expectUp(o);
    expect(facts(o).Resolver).toBe(`127.0.0.1:${good.port}`);
  }, 15_000);

  it('uses the system resolver library for common types and the wire for the rest', async () => {
    const dns = await use(fakeDns());
    const system = (hostname: string, recordType: string, extra: Record<string, unknown> = {}) => run('dns', { hostname, recordType, resolver: `127.0.0.1:${dns.port}`, ...extra });
    const a = await system('example.test', 'A');
    expectUp(a, /^2 A record\(s\) in \d+ms$/);
    expect(a.details?.records?.sort()).toEqual(['192.0.2.10', '192.0.2.11']);
    expect(a.details?.facts).toBeUndefined();
    expect((await system('example.test', 'MX')).details?.records).toEqual(['10 mail.example.test']);
    expect((await system('192.0.2.10', 'PTR')).details?.records).toEqual(['example.test']);
    expectDown(await system('example.test', 'A', { expected: '198.51.100.1' }), /^Expected A record\(s\) missing: 198\.51\.100\.1$/);
    expectDown(await system('missing.example.test', 'A'), /ENOTFOUND/);
    // TLSA is not something the OS resolver can answer, so it goes over UDP.
    const tlsa = await system('_443._tcp.example.test', 'TLSA');
    expectUp(tlsa, /^1 TLSA record/);
    expect(facts(tlsa).Transport).toBe('UDP');
  });
});
