// Certificate & domain inventory end to end: the REST API against real local TLS servers, alerts
// paged through services, notices to a webhook channel, RDAP and crt.sh fakes.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts } from '../src/db/schema';
import { DAY_MS, type CertDomain, type CertEndpointDetail, type CertListResponse } from '../src/shared/certs';
import { reconcileCt } from '../src/telemetry/certs/ct';
import { evaluateAll } from '../src/telemetry/certs/engine';
import { certMetricSamples } from '../src/telemetry/certs/metrics';
import { mintCa, mintCert, type MintedCert } from '../src/telemetry/certs/mint';
import { clearRdapBootstrapCache, setCaaResolver } from '../src/telemetry/certs/rdap';
import { bootApm, type Session } from './apm-fixtures';
import { crtShRecord, jsonServer, rdapDomain, tlsServer, type FakeHttp, type FakeTlsServer } from './certs-fixtures';

// Real clock: the scanner reads certificates against the current time.
const NOW = Date.now();

let s: Session;
let serviceId: string;
let channelId: string;
const hooks: Array<Record<string, any>> = [];
let hookServer: http.Server;

const acme = mintCa('Acme Issuing CA', 'Acme Corp');
const globex = mintCa('Globex R1', 'Globex Trust');
const leaf = (issuer: MintedCert, cn: string, daysLeft: number, sans?: string[]) =>
  mintCert(issuer, { cn, notBefore: NOW - 30 * DAY_MS, notAfter: NOW + daysLeft * DAY_MS, ...(sans ? { sans } : {}) });
const dn = (ca: MintedCert) => `C=US, O=${ca.subject.o}, CN=${ca.subject.cn}`;

const servers: FakeTlsServer[] = [];
async function serve(cert: MintedCert): Promise<FakeTlsServer> {
  const srv = await tlsServer({ key: cert.key, cert: cert.cert });
  servers.push(srv);
  return srv;
}

const fakes: FakeHttp[] = [];
let rdapRecords: Record<string, unknown> = {};
let ctRecords: Array<ReturnType<typeof crtShRecord>> = [];
/** Overrides the crt.sh fake's answer (outages, rate limits). */
let ctReply: [number, unknown] | null = null;

async function addEndpoint(host: string, port: number, extra: Record<string, unknown> = {}): Promise<CertEndpointDetail> {
  const res = await s.call('POST', '/certificates', { body: { host, port, address: '127.0.0.1', kind: 'https', scanNow: true, ...extra } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

const scan = (id: string) => s.ok<CertEndpointDetail>('POST', `/certificates/${id}/scan`);

async function alertRows(dedupPrefix: string) {
  return s.opsvorn.ctx.db
    .select()
    .from(alerts)
    .where(and(eq(alerts.source, 'certificates'), like(alerts.dedupKey, `${dedupPrefix}%`)));
}

beforeAll(async () => {
  s = await bootApm();
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hooks.push(JSON.parse(body));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  const hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;

  serviceId = (await s.ok('POST', '/services', { body: { name: 'Storefront' } })).id;
  channelId = (await s.ok('POST', '/channels', { body: { name: 'Cert news', type: 'webhook', config: { url: hookUrl } } })).id;

  const rdap = await jsonServer((path) => {
    if (path === '/bootstrap') return [200, { services: [[['test'], [`${rdap.url}/rdap/`]]] }];
    const m = /^\/rdap\/domain\/(.+)$/.exec(path);
    const rec = m ? rdapRecords[decodeURIComponent(m[1]!)] : undefined;
    return rec ? [200, rec] : [404, { errorCode: 404, title: 'Not found' }];
  });
  const crtsh = await jsonServer(() => ctReply ?? [200, ctRecords]);
  fakes.push(rdap, crtsh);
  clearRdapBootstrapCache();
  setCaaResolver(async () => []);

  await s.ok('PUT', '/certificates/settings', {
    body: {
      extraCaPem: acme.cert + globex.cert,
      defaultServiceId: serviceId,
      noticeChannelIds: [channelId],
      rdapBootstrapUrl: `${rdap.url}/bootstrap`,
      ctBaseUrl: crtsh.url,
    },
  });
});

afterAll(async () => {
  setCaaResolver(null);
  clearRdapBootstrapCache();
  await Promise.all(servers.map((x) => x.close()));
  await Promise.all(fakes.map((f) => f.close()));
  await new Promise<void>((resolve) => hookServer?.close(() => resolve()));
  await s?.opsvorn.close();
});

describe('endpoints', () => {
  let expiring: FakeTlsServer;
  let expiringId: string;

  it('adds an endpoint, scans it right away and pages before the certificate expires', async () => {
    expiring = await serve(leaf(acme, 'expiring.acme.test', 5.5));
    const d = await addEndpoint(`expiring.acme.test:${expiring.port}`, expiring.port, { label: 'Checkout' });
    expiringId = d.endpoint.id;
    expect(d.endpoint).toMatchObject({ host: 'expiring.acme.test', port: expiring.port, label: 'Checkout', source: 'manual', status: 'critical', issuer: 'Acme Corp', expiryLevel: 7 });
    expect(d.result).toMatchObject({ ok: true, trusted: true, hostnameMatch: true });
    expect(d.history).toHaveLength(1);
    expect(d.changes.map((c) => c.kind)).toEqual(['first_seen']);
    const name = `expiring.acme.test:${expiring.port}`;
    expect(d.alerts).toEqual([expect.objectContaining({ severity: 'high', summary: `TLS certificate for ${name} expires in 5 days` })]);

    const dup = await s.call('POST', '/certificates', { body: { host: name } });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toContain('already in the inventory');
    expect((await s.call('POST', '/certificates', { body: { host: 'not a host' } })).statusCode).toBe(400);
    expect((await s.call('POST', '/certificates', { body: { host: 'http://files.acme.test' } })).json().error).toContain('has no TLS');

    const list = await s.ok<CertListResponse>('GET', '/certificates');
    expect(list.endpoints.map((e) => e.host)).toEqual(['expiring.acme.test']);
    expect(list.summary).toMatchObject({ total: 1, expiring7: 1, untrusted: 0 });
    expect(list.summary.nextExpiry?.id).toBe(expiringId);

    const patched = await s.ok<CertEndpointDetail>('PATCH', `/certificates/${expiringId}`, { body: { label: 'Checkout API', tags: ['pci'] } });
    expect(patched.endpoint).toMatchObject({ label: 'Checkout API', tags: ['pci'] });
  });

  it('escalates as deeper thresholds pass and resolves once a renewal is served', async () => {
    const key = `certs:expiring.acme.test:${expiring.port}:expiry`;
    await evaluateAll(s.opsvorn.ctx, NOW + 5 * DAY_MS);
    let [alert] = await alertRows(key);
    expect(alert).toMatchObject({ severity: 'critical', status: 'triggered', summary: `TLS certificate for expiring.acme.test:${expiring.port} expires in 12 hours` });

    hooks.length = 0;
    const renewed = leaf(acme, 'expiring.acme.test', 90);
    expiring.serve(renewed);
    const d = await scan(expiringId);
    expect(d.endpoint).toMatchObject({ status: 'ok', expiryLevel: null, serial: renewed.x509.serialNumber.toLowerCase().replace(/^0+/, '') });
    expect(d.alerts).toEqual([]);
    [alert] = await alertRows(key);
    expect(alert!.status).toBe('resolved');
    expect(d.changes[0]).toMatchObject({ kind: 'renewed', expected: true });
    // Expected renewals are not announced.
    expect(hooks).toEqual([]);
  });

  it('pages on a hostname mismatch, announces unexpected replacements and resolves once fixed', async () => {
    const good = leaf(acme, 'www.acme.test', 80);
    const www = await serve(good);
    const d = await addEndpoint('www.acme.test', www.port);
    const name = `www.acme.test:${www.port}`;
    expect(d.endpoint.status).toBe('ok');
    expect(d.alerts).toEqual([]);

    hooks.length = 0;
    www.serve(leaf(acme, 'intruder.example.test', 80));
    const broken = await scan(d.endpoint.id);
    expect(broken.endpoint.trustProblem).toBe('Hostname mismatch');
    expect(broken.alerts).toEqual([expect.objectContaining({ severity: 'critical', summary: `TLS certificate for ${name}: Hostname mismatch` })]);
    expect(broken.changes.map((c) => c.kind)).toContain('replaced');
    expect(hooks.length).toBeGreaterThan(0);
    expect(hooks.every((h) => h.event === 'notice' && h.title.startsWith(`Certificate change on ${name}`))).toBe(true);

    www.serve(good);
    const fixed = await scan(d.endpoint.id);
    expect(fixed.endpoint.trustProblem).toBeNull();
    expect(fixed.alerts).toEqual([]);
    const [policy] = await alertRows(`certs:${name}:policy`);
    expect(policy!.status).toBe('resolved');
  });

  it('pages critical for an expired certificate and resolves its alerts when the endpoint is deleted', async () => {
    const srv = await serve(leaf(acme, 'expired.acme.test', -2));
    const d = await addEndpoint('expired.acme.test', srv.port);
    expect(d.endpoint).toMatchObject({ status: 'critical', expiryLevel: 0 });
    expect(d.alerts).toEqual([expect.objectContaining({ severity: 'critical', summary: `TLS certificate for expired.acme.test:${srv.port} has expired` })]);

    expect((await s.call('DELETE', `/certificates/${d.endpoint.id}`)).statusCode).toBe(204);
    expect((await s.call('GET', `/certificates/${d.endpoint.id}`)).statusCode).toBe(404);
    const rows = await alertRows(`certs:expired.acme.test:${srv.port}:`);
    expect(rows.map((r) => r.status)).toEqual(['resolved']);
  });

  it('imports a list and exports CSV with spreadsheet formulas neutralised', async () => {
    const text = [
      '# inventory',
      'api.acme.test',
      'https://pay.acme.test:8443/checkout',
      'mail.acme.test:993',
      'legacy.acme.test,8443,legacy-sni.acme.test,Legacy portal',
      'bad_host!',
      'api.acme.test',
      'https://www.acme.test:' + (await s.ok<CertListResponse>('GET', '/certificates')).endpoints.find((e) => e.host === 'www.acme.test')!.port,
    ].join('\n');
    const res = await s.ok('POST', '/certificates/import', { body: { text, tags: ['imported'] } });
    expect(res).toMatchObject({ created: 4, existing: 1, errors: [{ line: 6, text: 'bad_host!', error: 'Invalid hostname' }] });

    const list = await s.ok<CertListResponse>('GET', '/certificates');
    const byHost = new Map(list.endpoints.map((e) => [`${e.host}:${e.port}`, e]));
    expect(byHost.get('mail.acme.test:993')).toMatchObject({ kind: 'tls', status: 'pending', source: 'import', tags: ['imported'] });
    expect(byHost.get('pay.acme.test:8443')?.kind).toBe('https');
    expect(byHost.get('legacy.acme.test:8443')).toMatchObject({ servername: 'legacy-sni.acme.test', label: 'Legacy portal' });

    const api = byHost.get('api.acme.test:443')!;
    await s.ok('PATCH', `/certificates/${api.id}`, { body: { label: '=HYPERLINK("http://evil.test","x")' } });
    const csv = await s.call('GET', '/certificates/export');
    expect(csv.headers['content-type']).toContain('text/csv');
    const lines = csv.body.trim().split('\n');
    expect(lines[0]).toBe('host,port,servername,label,status,grade,not_after,days_left,issuer,subject,serial,protocol,service,source,last_scan');
    expect(lines.find((l) => l.startsWith('api.acme.test,'))).toContain(`"'=HYPERLINK(""http://evil.test"",""x"")"`);
    expect(lines).toHaveLength(1 + list.endpoints.length);
  });

  it('connects through an address with a port and keeps the endpoint identity', async () => {
    const srv = await serve(leaf(acme, 'portal.acme.test', 60));
    const res = await s.call('POST', '/certificates', { body: { host: 'portal.acme.test', address: ` 127.0.0.1:${srv.port} `, scanNow: true } });
    expect(res.statusCode, res.body).toBe(201);
    const d: CertEndpointDetail = res.json();
    expect(d.endpoint).toMatchObject({ host: 'portal.acme.test', port: 443, address: `127.0.0.1:${srv.port}` });
    expect(d.result).toMatchObject({ ok: true, hostnameMatch: true, address: '127.0.0.1' });

    const bad = await s.call('POST', '/certificates', { body: { host: 'portal2.acme.test', address: '127.0.0.1:70000' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('optionally with :port');
    const v6 = await s.ok<CertEndpointDetail>('PATCH', `/certificates/${d.endpoint.id}`, { body: { address: '[::1]' } });
    expect(v6.endpoint.address).toBe('::1');
    await s.call('DELETE', `/certificates/${d.endpoint.id}`);
  });

  it('queues bulk rescans', async () => {
    const all = await s.ok('POST', '/certificates/scan', { body: {} });
    expect(all.queued).toBeGreaterThanOrEqual(6);
    const one = await s.ok('POST', '/certificates/scan', { body: { ids: [expiringId] } });
    expect(one.queued).toBe(1);
  });
});

describe('access and settings', () => {
  it('enforces roles', async () => {
    const viewer = await s.addUser('Vera', 'viewer');
    const responder = await s.addUser('Ray', 'responder');
    expect((await s.call('GET', '/certificates', { cookie: viewer.cookie })).statusCode).toBe(200);
    expect((await s.call('GET', '/certificates/settings', { cookie: viewer.cookie })).statusCode).toBe(200);
    expect((await s.call('POST', '/certificates', { body: { host: 'x.acme.test' }, cookie: viewer.cookie })).statusCode).toBe(403);
    expect((await s.call('POST', '/certificates/domains', { body: { domain: 'x.test' }, cookie: viewer.cookie })).statusCode).toBe(403);
    expect((await s.call('POST', '/certificates/scan', { body: {}, cookie: responder.cookie })).statusCode).toBe(200);
    expect((await s.call('PUT', '/certificates/settings', { body: { minGrade: 'A' }, cookie: responder.cookie })).statusCode).toBe(403);
  });

  it('validates settings', async () => {
    const bad = async (body: Record<string, unknown>) => {
      const res = await s.call('PUT', '/certificates/settings', { body });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      return res.json().error as string;
    };
    expect(await bad({ extraCaPem: leaf(acme, 'leaf.acme.test', 30).cert })).toContain('is not a CA certificate');
    expect(await bad({ extraCaPem: 'not a certificate' })).toContain('paste PEM certificates');
    expect(await bad({ noticeChannelIds: [randomUUID()] })).toBe('Unknown notification channel');
    expect(await bad({ defaultServiceId: randomUUID() })).toBe('Unknown service');
    await bad({ rdapBootstrapUrl: 'not a url' });
    await bad({ thresholds: [] });

    const saved = await s.ok('PUT', '/certificates/settings', { body: { renewalWindowDays: 40 } });
    expect(saved).toMatchObject({ renewalWindowDays: 40, defaultServiceId: serviceId, noticeChannelIds: [channelId] });
    await s.ok('PUT', '/certificates/settings', { body: { renewalWindowDays: 45 } });
  });
});

describe('discovery', () => {
  it('tracks endpoints that monitors check, keeps deleted ones out and flags orphans', async () => {
    const shop = await s.ok('POST', '/monitors', { body: { type: 'http', name: 'Shop', config: { url: 'https://shop.acme.dev/checkout' } } });
    const apiMon = await s.ok('POST', '/monitors', { body: { type: 'tls', name: 'API TLS', config: { host: 'api.acme.dev', port: 8443 } } });
    await s.ok('POST', '/monitors', { body: { type: 'http', name: 'Plain', config: { url: 'http://plain.acme.dev/' } } });

    const first = await s.ok('POST', '/certificates/discover');
    expect(first).toMatchObject({ created: 2, domainsCreated: 1 });
    const found = (await s.ok<CertListResponse>('GET', '/certificates')).endpoints.filter((e) => e.host.endsWith('.acme.dev'));
    expect(found.map((e) => [e.host, e.port, e.source, e.monitorIds, e.kind])).toEqual([
      ['api.acme.dev', 8443, 'monitor', [apiMon.id], 'https'],
      ['shop.acme.dev', 443, 'monitor', [shop.id], 'https'],
    ]);
    const domains = await s.ok<{ domains: CertDomain[] }>('GET', '/certificates/domains');
    expect(domains.domains.find((d) => d.domain === 'acme.dev')).toMatchObject({ source: 'auto', endpoints: 2 });

    // Deleted while a monitor still checks it: hidden, and discovery leaves it out.
    const shopEp = found.find((e) => e.host === 'shop.acme.dev')!;
    expect((await s.call('DELETE', `/certificates/${shopEp.id}`)).statusCode).toBe(204);
    expect(await s.ok('POST', '/certificates/discover')).toMatchObject({ created: 0 });
    expect((await s.ok<CertListResponse>('GET', '/certificates')).endpoints.some((e) => e.host === 'shop.acme.dev')).toBe(false);

    // Added back by hand: the same row comes back.
    const revived = await s.call('POST', '/certificates', { body: { host: 'https://shop.acme.dev/' } });
    expect(revived.statusCode).toBe(201);
    expect(revived.json().endpoint).toMatchObject({ id: shopEp.id, source: 'manual', enabled: true, orphaned: false });

    // The monitor goes away: the discovered endpoint is flagged, the manual one is not.
    await s.ok('DELETE', `/monitors/${apiMon.id}`);
    await s.ok('DELETE', `/monitors/${shop.id}`);
    expect(await s.ok('POST', '/certificates/discover')).toMatchObject({ orphaned: 1 });
    const after = (await s.ok<CertListResponse>('GET', '/certificates')).endpoints;
    expect(after.find((e) => e.host === 'api.acme.dev')).toMatchObject({ orphaned: true, monitorIds: [] });
    expect(after.find((e) => e.host === 'shop.acme.dev')).toMatchObject({ orphaned: false, monitorIds: [] });
  });

  it('trusts the certificate authority of the monitor that checks an endpoint', async () => {
    const initech = mintCa('Initech CA', 'Initech');
    const srv = await serve(leaf(initech, 'vault.initech.test', 60.5));
    const config = { host: '127.0.0.1', port: srv.port, servername: 'vault.initech.test' };
    const test = (extra: object) => s.ok('POST', '/monitors/test', { body: { type: 'tls', config: { ...config, ...extra } } });
    expect(await test({})).toMatchObject({ status: 'down', message: expect.stringMatching(/^Certificate not trusted/) });
    expect(await test({ ca: initech.cert })).toMatchObject({ status: 'up', message: 'Certificate valid for 60 more day(s)' });
    expect(await test({ ca: globex.cert })).toMatchObject({ status: 'down', message: expect.stringMatching(/^Certificate not trusted/) });
    expect((await s.call('POST', '/monitors/test', { body: { type: 'tls', config: { ...config, ca: 'not a certificate' } } })).statusCode).toBe(400);

    const mon = await s.ok('POST', '/monitors', { body: { type: 'tls', name: 'Vault TLS', config: { ...config, ca: initech.cert } } });
    await s.ok('POST', '/certificates/discover');
    const found = (await s.ok<CertListResponse>('GET', '/certificates')).endpoints.find((e) => e.port === srv.port)!;
    expect(found.monitorIds).toEqual([mon.id]);
    expect(await scan(found.id)).toMatchObject({ endpoint: { status: 'ok', trustProblem: null } });
    await s.ok('DELETE', `/monitors/${mon.id}`);
    await s.call('DELETE', `/certificates/${found.id}`);
  });
});

describe('domains', () => {
  it('looks registrations up over RDAP and pages on expiry and registry holds', async () => {
    rdapRecords = {
      'acme.test': rdapDomain('acme.test', { expires: NOW + 20.5 * DAY_MS, registrar: 'Gandi SAS', dnssec: true }),
      'lapsed.test': rdapDomain('lapsed.test', { expires: NOW - 10 * DAY_MS, statuses: ['redemption period'] }),
    };
    setCaaResolver(async (d) => (d === 'acme.test' ? [{ issue: 'letsencrypt.org' }] : []));

    const add = async (domain: string) => {
      const res = await s.call('POST', '/certificates/domains', { body: { domain, watchCt: false } });
      expect(res.statusCode, res.body).toBe(201);
      return res.json() as CertDomain;
    };
    const acmeD = await add('https://Acme.test/');
    expect(acmeD).toMatchObject({ domain: 'acme.test', status: 'pending', source: 'manual' });
    expect((await s.call('POST', '/certificates/domains', { body: { domain: 'acme.test' } })).statusCode).toBe(409);
    expect((await s.call('POST', '/certificates/domains', { body: { domain: '10.0.0.1' } })).statusCode).toBe(400);

    const checked = await s.ok<CertDomain>('POST', `/certificates/domains/${acmeD.id}/check`);
    expect(checked).toMatchObject({
      status: 'warning',
      registrar: 'Gandi SAS',
      dnssec: true,
      caa: ['letsencrypt.org'],
      nameservers: ['ns1.example-dns.test', 'ns2.example-dns.test'],
      expiryLevel: 30,
      lastError: null,
    });
    const [expiry] = await alertRows('certs:domain:acme.test:expiry');
    expect(expiry).toMatchObject({ severity: 'warning', summary: 'Domain acme.test expires in 20 days', serviceId });

    const lapsed = await s.ok<CertDomain>('POST', `/certificates/domains/${(await add('lapsed.test')).id}/check`);
    expect(lapsed).toMatchObject({ status: 'critical', expiryLevel: 0 });
    const lapsedAlerts = await alertRows('certs:domain:lapsed.test:');
    expect(lapsedAlerts.map((a) => [a.severity, a.summary]).sort()).toEqual([
      ['critical', 'Domain lapsed.test has expired'],
      ['critical', 'Domain lapsed.test is in its redemption period (expired, not yet released)'],
    ]);

    const missing = await s.ok<CertDomain>('POST', `/certificates/domains/${(await add('missing.test')).id}/check`);
    expect(missing).toMatchObject({ status: 'error', lastError: 'Not found in the registry (is the domain registered?)' });

    // Deleting resolves the alerts; adding it back starts from scratch.
    expect((await s.call('DELETE', `/certificates/domains/${lapsed.id}`)).statusCode).toBe(204);
    expect((await alertRows('certs:domain:lapsed.test:')).map((a) => a.status)).toEqual(['resolved', 'resolved']);
    const listed = await s.ok<{ domains: CertDomain[] }>('GET', '/certificates/domains');
    expect(listed.domains.map((d) => d.domain)).not.toContain('lapsed.test');
    const again = await add('lapsed.test');
    expect(again).toMatchObject({ id: lapsed.id, status: 'pending', expiryLevel: null, registrar: null, expiresAt: null, statuses: [], lastCheckedAt: null });
  });
});

describe('certificate transparency', () => {
  it('baselines, flags undeployed certificates from unexpected issuers, and learns allowed issuers', async () => {
    const deployed = leaf(acme, 'shop.acme.test', 60);
    const shop = await serve(deployed);
    const ep = await addEndpoint('shop.acme.test', shop.port);
    expect(ep.endpoint.issuer).toBe('Acme Corp');

    const domains = await s.ok<{ domains: CertDomain[] }>('GET', '/certificates/domains');
    const domainId = domains.domains.find((d) => d.domain === 'acme.test')!.id;
    // CAA would make Let's Encrypt the only expected CA; this test is about observed issuers.
    setCaaResolver(async () => []);
    await s.ok('PATCH', `/certificates/domains/${domainId}`, { body: { watchCt: true } });
    await s.ok('POST', `/certificates/domains/${domainId}/check`);

    const rec = (id: number, cert: MintedCert, issuer: MintedCert, names: string[]) =>
      crtShRecord({ id, serial: cert.x509.serialNumber, issuer: dn(issuer), cn: names[0]!, names, logged: NOW - id * 3_600_000 });
    ctRecords = [rec(1, deployed, acme, ['shop.acme.test']), rec(2, leaf(acme, 'old.acme.test', 40), acme, ['old.acme.test'])];
    const base = await s.ok('POST', `/certificates/domains/${domainId}/ct`);
    expect(base).toEqual({ found: 2, added: 2, open: 0, baseline: true });

    hooks.length = 0;
    const next = leaf(globex, 'shop.acme.test', 90);
    ctRecords = [...ctRecords, rec(3, next, globex, ['shop.acme.test']), rec(4, leaf(globex, 'login.acme.test', 90), globex, ['login.acme.test'])];
    const polled = await s.ok('POST', `/certificates/domains/${domainId}/ct`);
    expect(polled).toEqual({ found: 4, added: 2, open: 2, baseline: false });
    let ct = await s.ok('GET', `/certificates/ct?domainId=${domainId}&state=open`);
    expect(ct.entries.map((e: any) => [e.commonName, e.flags])).toEqual([
      ['shop.acme.test', ['unknown_cert', 'unexpected_issuer']],
      ['login.acme.test', ['unknown_cert', 'unexpected_issuer']],
    ]);
    // Unexpected issuers are announced right away, in one notice per domain.
    expect(hooks.map((h) => [h.event, h.title, h.severity])).toEqual([['notice', '2 new certificates for acme.test in certificate transparency logs', 'warning']]);

    // Allowing Globex keeps the observed issuer (Acme) allowed too.
    const allowed = await s.ok<CertDomain>('POST', `/certificates/domains/${domainId}/allow-issuer`, { body: { issuer: dn(globex) } });
    expect(allowed.allowedIssuers).toEqual(['Acme Corp', 'Globex Trust']);
    ct = await s.ok('GET', `/certificates/ct?domainId=${domainId}`);
    expect(ct.entries.filter((e: any) => e.state === 'open').map((e: any) => [e.commonName, e.flags])).toEqual([
      ['shop.acme.test', ['unknown_cert']],
      ['login.acme.test', ['unknown_cert']],
    ]);
    expect(ct.entries.filter((e: any) => e.state === 'ok')).toHaveLength(2);

    // The renewal shows up on the endpoint: its entry closes.
    shop.serve(next);
    await scan(ep.endpoint.id);
    await reconcileCt(s.opsvorn.ctx);
    ct = await s.ok('GET', `/certificates/ct?domainId=${domainId}&state=open`);
    expect(ct.entries.map((e: any) => e.commonName)).toEqual(['login.acme.test']);

    const login = ct.entries[0];
    expect(await s.ok('POST', '/certificates/ct/ack', { body: { ids: [login.id] } })).toEqual({ acknowledged: 1 });
    ct = await s.ok('GET', `/certificates/ct?domainId=${domainId}`);
    expect(ct.entries.find((e: any) => e.id === login.id)).toMatchObject({ state: 'acknowledged', acknowledgedBy: 'Olive Owner' });
  });

  it('reports a failing log search', async () => {
    const domains = await s.ok<{ domains: CertDomain[] }>('GET', '/certificates/domains');
    const missing = domains.domains.find((d) => d.domain === 'missing.test')!;
    const poll = async () => {
      const res = await s.call('POST', `/certificates/domains/${missing.id}/ct`);
      expect(res.statusCode).toBe(502);
      return res.json().error as string;
    };
    try {
      ctReply = [503, { message: 'busy' }];
      expect(await poll()).toBe('Certificate transparency search failed: crt.sh answered HTTP 503 (busy, retrying later)');
      ctReply = [200, { message: 'rate limited' }];
      expect(await poll()).toBe('Certificate transparency search failed: crt.sh returned an unexpected response');
    } finally {
      ctReply = null;
    }
    const after = await s.ok<{ domains: CertDomain[] }>('GET', '/certificates/domains');
    expect(after.domains.find((d) => d.id === missing.id)?.ctLastError).toBe('crt.sh returned an unexpected response');
  });
});

describe('metrics', () => {
  it('publishes expiry, grade and reachability gauges', async () => {
    const samples = await certMetricSamples(s.opsvorn.ctx);
    const days = samples.find((m) => m.name === 'certs.days_to_expiry' && m.tags?.host === 'www.acme.test');
    expect(days).toMatchObject({ kind: 'gauge', unit: 'day', tags: expect.objectContaining({ issuer: 'Acme Corp', service: 'Storefront' }) });
    expect(days!.value).toBeGreaterThan(79);
    expect(days!.value).toBeLessThanOrEqual(80);
    expect(samples.some((m) => m.name === 'certs.grade_score' && m.tags?.host === 'www.acme.test')).toBe(true);
    expect(samples.find((m) => m.name === 'certs.reachable' && m.tags?.host === 'www.acme.test')?.value).toBe(1);
    expect(samples.find((m) => m.name === 'certs.endpoints' && m.tags?.status === 'pending')?.value).toBeGreaterThan(0);
    expect(samples.find((m) => m.name === 'certs.domain.days_to_expiry' && m.tags?.domain === 'acme.test')).toMatchObject({ tags: { domain: 'acme.test', registrar: 'Gandi SAS', service: 'Storefront' } });
  });
});
