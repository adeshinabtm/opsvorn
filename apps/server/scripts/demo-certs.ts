// Demo data for Certificates & Domains: ten TLS endpoints served on 127.0.0.1 by a private demo
// PKI, each with weeks of scan history, plus three registered domains (RDAP) and a certificate
// transparency watch. A small fake answers RDAP, crt.sh and the CA's AIA URL for `.test` names and
// hands everything else to the real services. The endpoints keep their logical names (shop.acme.test:443)
// and reach their local server through the endpoint's "Connect to" address.
//
//   shop.acme.test        renewed 20 days ago inside the renewal window, A+
//   checkout.acme.test    expires in 9 days (warning page on Checkout)
//   api.acme.test         replaced 2 days ago, weeks before expiry, RSA → EC (unexpected change)
//   search.acme.test      expires in 5 days, short HSTS (high page on Search)
//   partners.acme.test    re-enabled TLS 1.0 four days ago: grade dropped A → B
//   status.acme.test      serving the www certificate since the latest scan (critical page on Storefront)
//   auth.acme.test        does not send its intermediate (high page on Storefront)
//   dashboards.ops.acme.test self-signed, F (not routed to a service)
//   old-promo.acme.test   expired 3 days ago (not routed)
//   mail.acme.test:993    RSA 1024, SHA-1, TLS 1.0 only
//
// Domains: acme.test (CT watch: an unexpected issuer and an undeployed certificate are open),
// acme-shop.test (registration expires in 12 days) and acme-pay.test (lapsed, in its redemption period).
import { randomBytes } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { asc, eq, inArray } from 'drizzle-orm';
import { certCtEntries, certDomains, certEndpoints, certScans } from '../src/db/schema';
import { DAY_MS, DEFAULT_CERT_SETTINGS, type CertEndpointKind, type CertScanResult, type CertSettings } from '../src/shared/certs';
import { announcePending, pollCt } from '../src/telemetry/certs/ct';
import { discover } from '../src/telemetry/certs/discovery';
import { scanEndpointById } from '../src/telemetry/certs/engine';
import { gradeScan } from '../src/telemetry/certs/grade';
import { mintCa, mintCert, type MintedCert } from '../src/telemetry/certs/mint';
import { checkDomain, clearRdapBootstrapCache, setCaaResolver } from '../src/telemetry/certs/rdap';
import { scanEndpoint } from '../src/telemetry/certs/scanner';
import { extraCaList, loadCertSettings } from '../src/telemetry/certs/settings';
import { applyScan, type EndpointRow } from '../src/telemetry/certs/store';
import type { DemoKit, DemoSeed } from './demo-kit';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = DAY_MS;
const PKI = 'Acme Demo PKI';
const ISSUING_CA = 'Acme Issuing CA 1';
const HSTS_PRELOAD = 'max-age=63072000; includeSubDomains; preload';
/** TLS 1.2 and 1.3 with AEAD suites only, as a well-kept edge would serve. */
const MODERN = {
  minVersion: 'TLSv1.2',
  ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305',
} as const;
const LEGACY = { minVersion: 'TLSv1', ciphers: 'DEFAULT:@SECLEVEL=0' } as const;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

// ------------------------------------------------------------------ local servers

interface SiteConfig {
  /** Leaf key and the PEM chain as sent, leaf first. */
  key: string;
  cert: string;
  minVersion?: tls.SecureVersion;
  maxVersion?: tls.SecureVersion;
  ciphers?: string;
  hsts?: string;
}

interface Site {
  port: number;
  close(): Promise<void>;
}

/** A TLS server on 127.0.0.1 answering every request with a tiny HTTP response. */
function tlsSite(o: SiteConfig): Promise<Site> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<tls.TLSSocket>();
    const server = tls.createServer(
      { key: o.key, cert: o.cert, ...(o.minVersion ? { minVersion: o.minVersion } : {}), ...(o.maxVersion ? { maxVersion: o.maxVersion } : {}), ...(o.ciphers ? { ciphers: o.ciphers } : {}) },
      (sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
        sock.on('error', () => undefined);
        sock.setTimeout(10_000, () => sock.destroy());
        sock.once('data', () =>
          sock.end(`HTTP/1.1 200 OK\r\n${o.hsts ? `Strict-Transport-Security: ${o.hsts}\r\n` : ''}Content-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`),
        );
      },
    );
    server.on('tlsClientError', () => undefined);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      }),
    );
  });
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

const closeHttp = (server: http.Server) =>
  new Promise<void>((done) => {
    server.closeAllConnections();
    server.close(() => done());
  });

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ------------------------------------------------------------------ the story

interface Issued {
  minted: MintedCert;
  /** crt.sh's issuer_name. */
  issuerDn: string;
  cn: string;
  sans: string[];
  notBefore: number;
  notAfter: number;
}

interface Phase extends SiteConfig {
  /** First scan with this configuration. */
  from: number;
}

interface Story {
  host: string;
  port?: number;
  kind?: CertEndpointKind;
  label: string;
  tags: string[];
  serviceId: string | null;
  /** Configurations already scanned before the demo starts, oldest first. */
  phases: Phase[];
  /** What the server answers now, when it differs from the last phase (the first live scan finds it). */
  live?: SiteConfig;
}

interface CtRecord {
  id: number;
  issued: { issuerDn: string; cn: string; sans: string[]; notBefore: number; notAfter: number; serial: string };
  logged: number;
}

const ts = (t: number) => new Date(t).toISOString().replace('Z', '').replace(/\.\d+$/, '');

function crtSh(r: CtRecord) {
  return {
    issuer_ca_id: 1,
    issuer_name: r.issued.issuerDn,
    common_name: r.issued.cn,
    name_value: r.issued.sans.join('\n'),
    id: r.id,
    entry_timestamp: ts(r.logged),
    not_before: ts(r.issued.notBefore),
    not_after: ts(r.issued.notAfter),
    serial_number: r.issued.serial,
    result_count: 2,
  };
}

function rdapDomain(domain: string, p: { registered: number; expires: number; changed: number; registrar: string; statuses: string[]; nameservers: string[]; dnssec: boolean }) {
  return {
    objectClassName: 'domain',
    ldhName: domain.toUpperCase(),
    status: p.statuses,
    events: [
      { eventAction: 'registration', eventDate: new Date(p.registered).toISOString() },
      { eventAction: 'expiration', eventDate: new Date(p.expires).toISOString() },
      { eventAction: 'last changed', eventDate: new Date(p.changed).toISOString() },
    ],
    entities: [
      {
        objectClassName: 'entity',
        handle: '1910',
        roles: ['registrar'],
        vcardArray: ['vcard', [['version', {}, 'text', '4.0'], ['fn', {}, 'text', p.registrar]]],
      },
    ],
    nameservers: p.nameservers.map((n) => ({ objectClassName: 'nameserver', ldhName: n })),
    secureDNS: { delegationSigned: p.dnssec },
  };
}

/** Scan history for one endpoint: rescored at the scan ticks where its outcome changed. */
async function backfill(kit: DemoKit, settings: CertSettings, story: Story, id: string, live: Site, liveConfig: SiteConfig): Promise<void> {
  const { ctx } = kit;
  const now = Date.now();
  const interval = settings.scanIntervalMinutes * MINUTE;
  const first = story.phases[0]!.from;
  const tick = (t: number) => first + Math.ceil((t - first) / interval) * interval;
  const kind = story.kind ?? 'https';
  let [row] = (await ctx.db.select().from(certEndpoints).where(eq(certEndpoints.id, id))) as EndpointRow[];

  for (const [i, phase] of story.phases.entries()) {
    const from = tick(phase.from);
    const end = i + 1 < story.phases.length ? tick(story.phases[i + 1]!.from) : now;
    const site = phase === liveConfig ? live : await tlsSite(phase);
    let base: CertScanResult;
    try {
      base = await scanEndpoint(
        { host: story.host, port: story.port ?? 443, address: '127.0.0.1', connectPort: site.port, kind },
        { timeoutMs: settings.timeoutMs, extraCa: extraCaList(settings), now: from, ocspFetch: false },
      );
    } finally {
      if (site !== live) await site.close();
    }
    if (!base.ok) throw new Error(`scanning ${story.host} failed: ${base.error}`);
    const leaf = base.chain[0]!;
    // The grade moves as expiry nears (30 and 7 days) and when it passes.
    const times = [from, ...[30, 7, 0].map((d) => tick(leaf.notAfter - d * DAY + 1))].filter((t) => t >= from && t < end);
    for (const t of [...new Set(times)].sort((a, b) => a - b)) {
      const r: CertScanResult = structuredClone(base);
      r.at = t;
      // TLS verification ran against today's clock: a certificate that has expired since was valid then.
      if (r.trustError === 'CERT_HAS_EXPIRED' && t <= leaf.notAfter) Object.assign(r, { trusted: true, trustError: null, trustSource: 'internal' });
      const g = gradeScan(r, kind, t);
      Object.assign(r, { grade: g.grade, score: g.score, gradeItems: g.items });
      const applied = await applyScan(ctx, row!, r, settings);
      if (applied) row = applied.row;
    }
  }

  // Today's scan (finds a live change, announces it, raises alerts) on the real server.
  await scanEndpointById(ctx, id, { settings });

  // Runs as the scheduler would have left them: one scan every interval until the next outcome
  // (today's scan stands in for the tick it falls on).
  const runs = await ctx.db.select({ id: certScans.id, at: certScans.at, lastAt: certScans.lastAt }).from(certScans).where(eq(certScans.endpointId, id)).orderBy(asc(certScans.at));
  for (const [i, run] of runs.entries()) {
    const at = run.at.getTime();
    const next = runs[i + 1];
    const lastAt = next ? at + Math.max(0, Math.floor((next.at.getTime() - at - interval / 2) / interval)) * interval : run.lastAt.getTime();
    await ctx.db
      .update(certScans)
      .set({ lastAt: new Date(lastAt), count: Math.floor((lastAt - at) / interval) + 1 })
      .where(eq(certScans.id, run.id));
  }
  await ctx.db.update(certEndpoints).set({ createdAt: new Date(first) }).where(eq(certEndpoints.id, id));
}

export const seed: DemoSeed = async (kit) => {
  const { ctx, api } = kit;
  const now = Date.now();
  const sites: Site[] = [];
  let stopped = false;

  // Real RDAP servers for real domains (discovered from monitors): IANA's bootstrap, fetched in the background.
  const ianaAbort = new AbortController();
  const ianaTimer = setTimeout(() => ianaAbort.abort(), 8000);
  ianaTimer.unref();
  let ianaServices: unknown[] = [];
  const iana = fetch(DEFAULT_CERT_SETTINGS.rdapBootstrapUrl, { signal: ianaAbort.signal })
    .then(async (res) => {
      const body = res.ok ? ((await res.json()) as { services?: unknown }) : null;
      if (!Array.isArray(body?.services)) return false;
      ianaServices = body.services;
      clearRdapBootstrapCache();
      return true;
    })
    .catch(() => false)
    .finally(() => clearTimeout(ianaTimer));

  // ---------------------------------------------------------------- the fake RDAP, crt.sh and AIA host
  let fakeUrl = '';
  const rdap = new Map<string, unknown>();
  let ctRecords: CtRecord[] = [];
  let issuingDer: Buffer = Buffer.alloc(0);
  const fake = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', fakeUrl);
    const send = (status: number, body: unknown, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };
    if (url.pathname === '/rdap/dns.json') {
      return send(200, { version: '1.0', publication: new Date().toISOString(), services: [[['test'], [`${fakeUrl}/rdap/`]], ...ianaServices] });
    }
    const domain = /^\/rdap\/domain\/([^/]+)$/.exec(url.pathname)?.[1]?.toLowerCase();
    if (domain) {
      const found = rdap.get(domain);
      return found ? send(200, found, 'application/rdap+json') : send(404, { errorCode: 404, title: 'Not Found' }, 'application/rdap+json');
    }
    if (url.pathname === '/pki/issuing-ca-1.crt') return send(200, issuingDer, 'application/pkix-cert');
    if (url.pathname === '/crtsh/' || url.pathname === '/crtsh') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const logId = Number(url.searchParams.get('id'));
      const known = ctRecords.find((r) => r.id === logId);
      if (known) {
        const rows: Array<[string, string]> = [
          ['Subject', known.issued.cn],
          ['Names', known.issued.sans.join(', ')],
          ['Issuer', known.issued.issuerDn],
          ['Serial', known.issued.serial],
          ['Not before', new Date(known.issued.notBefore).toUTCString()],
          ['Not after', new Date(known.issued.notAfter).toUTCString()],
          ['Logged', new Date(known.logged).toUTCString()],
        ];
        return send(
          200,
          `<!doctype html><html><head><meta charset="utf-8"><title>crt.sh ID ${known.id}</title></head><body style="font:14px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:44rem;color:#18181b">` +
            `<h1 style="font-size:20px">Certificate ${known.id}</h1><p style="color:#52525b">A certificate transparency entry from the Opsvorn demo. Real entries open on crt.sh.</p>` +
            `<table style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><th style="text-align:left;padding:4px 16px 4px 0;color:#52525b;font-weight:500">${k}</th><td style="padding:4px 0;font-family:ui-monospace,monospace">${escapeHtml(v)}</td></tr>`).join('')}</table></body></html>`,
          'text/html; charset=utf-8',
        );
      }
      const name = q.replace(/^%\./, '');
      if (name.endsWith('.test')) {
        const matching = ctRecords.filter((r) => r.issued.notAfter > Date.now() && r.issued.sans.some((n) => n === name || n.endsWith(`.${name}`)));
        return send(200, matching.map(crtSh));
      }
      res.writeHead(302, { location: `${DEFAULT_CERT_SETTINGS.ctBaseUrl.replace(/\/$/, '')}/${url.search}` }).end();
      return;
    }
    send(404, { error: 'not found' });
  });

  const close = async () => {
    stopped = true;
    ianaAbort.abort();
    setCaaResolver(null);
    await Promise.all([...sites.splice(0).map((s) => s.close()), fake.listening ? closeHttp(fake) : Promise.resolve()]);
  };

  try {
    fakeUrl = `http://127.0.0.1:${await listen(fake)}`;
    const resolver = new dnsPromises.Resolver({ timeout: 3000, tries: 2 });
    setCaaResolver(async (d) => (d === 'acme.test' ? [{ issue: 'letsencrypt.org' }] : d.endsWith('.test') ? [] : resolver.resolveCaa(d)));

    // ---------------------------------------------------------------- PKI
    const root = mintCa('Acme Demo Root CA', PKI);
    const issuing = mintCert(root, { cn: ISSUING_CA, o: PKI, ca: true, notBefore: now - 400 * DAY, notAfter: now + 5 * 365 * DAY });
    issuingDer = issuing.x509.raw;
    const aia = `${fakeUrl}/pki/issuing-ca-1.crt`;
    const issuerDn = `C=US, O=${PKI}, CN=${ISSUING_CA}`;
    const issue = (cn: string, from: number, to: number, o: { sans?: string[]; key?: 'ec' | 'rsa2048' | 'rsa1024'; hash?: 'sha256' | 'sha1'; ca?: MintedCert | null } = {}): Issued => {
      const sans = o.sans ?? [cn];
      const signer = o.ca === undefined ? issuing : o.ca;
      const minted = mintCert(signer, { cn, sans, notBefore: from, notAfter: to, key: o.key ?? 'ec', hash: o.hash ?? 'sha256', ...(signer ? { caIssuersUrl: aia } : {}) });
      return { minted, issuerDn: signer ? issuerDn : `CN=${cn}`, cn, sans, notBefore: from, notAfter: to };
    };
    const chain = (c: Issued) => c.minted.cert + issuing.cert;
    const site = (c: Issued, extra: Omit<SiteConfig, 'key' | 'cert'> = {}): SiteConfig => ({ key: c.minted.key, cert: chain(c), ...extra });

    // ---------------------------------------------------------------- settings first: trusting the CA rescans everything
    await api('PUT', '/certificates/settings', {
      extraCaPem: root.cert,
      rdapBootstrapUrl: `${fakeUrl}/rdap/dns.json`,
      ctBaseUrl: `${fakeUrl}/crtsh`,
      noticeChannelIds: [kit.story.opsChannelId],
    });
    const settings = await loadCertSettings(ctx.db);

    const services = await api<Json[]>('GET', '/services');
    const service = (name: string, fallback: string | null) => services.find((s) => s.name === name)?.id ?? fallback;
    const storefront = service('Storefront', kit.story.services.checkout);
    const checkout = service('Checkout', kit.story.services.checkout);
    const payments = service('Payments', kit.story.services.payments);
    const search = service('Search', kit.story.services.search);

    // ---------------------------------------------------------------- certificates
    const shop1 = issue('shop.acme.test', now - 85 * DAY, now + 5 * DAY, { sans: ['shop.acme.test', 'acme-shop.test'] });
    const shop2 = issue('shop.acme.test', now - 20 * DAY - 2 * HOUR, now + 70 * DAY, { sans: ['shop.acme.test', 'acme-shop.test'] });
    const checkout1 = issue('checkout.acme.test', now - 81 * DAY, now + 9 * DAY + 7 * HOUR);
    const api1 = issue('api.acme.test', now - 40 * DAY, now + 50 * DAY, { key: 'rsa2048' });
    const api2 = issue('api.acme.test', now - 2 * DAY - 3 * HOUR, now + 88 * DAY);
    const search1 = issue('search.acme.test', now - 85 * DAY, now + 5 * DAY + 9 * HOUR);
    const partners1 = issue('partners.acme.test', now - 31 * DAY, now + 59 * DAY);
    const status1 = issue('status.acme.test', now - 31 * DAY, now + 59 * DAY);
    const www1 = issue('www.acme.test', now - 10 * DAY, now + 80 * DAY, { sans: ['www.acme.test', 'acme.test'] });
    const auth1 = issue('auth.acme.test', now - 13 * DAY, now + 77 * DAY);
    const dashboards1 = issue('dashboards.ops.acme.test', now - 200 * DAY, now + 165 * DAY, { ca: null });
    const promo1 = issue('old-promo.acme.test', now - 93 * DAY, now - 3 * DAY);
    const mail1 = issue('mail.acme.test', now - 70 * DAY, now + 295 * DAY, { key: 'rsa1024', hash: 'sha1' });

    const statusLive = site(www1, { ...MODERN, hsts: HSTS_PRELOAD });
    const stories: Story[] = [
      {
        host: 'shop.acme.test',
        label: 'Storefront',
        tags: ['prod', 'edge'],
        serviceId: storefront,
        phases: [
          { from: now - 85 * DAY, ...site(shop1, { ...MODERN, hsts: HSTS_PRELOAD }) },
          { from: now - 20 * DAY, ...site(shop2, { ...MODERN, hsts: HSTS_PRELOAD }) },
        ],
      },
      {
        host: 'checkout.acme.test',
        label: 'Checkout',
        tags: ['prod', 'pci'],
        serviceId: checkout,
        phases: [{ from: now - 81 * DAY, ...site(checkout1, { ...MODERN, hsts: HSTS_PRELOAD }) }],
      },
      {
        host: 'api.acme.test',
        label: 'Payments API',
        tags: ['prod', 'pci', 'api'],
        serviceId: payments,
        phases: [
          { from: now - 40 * DAY, ...site(api1, { ...MODERN, hsts: HSTS_PRELOAD }) },
          { from: now - 2 * DAY, ...site(api2, { ...MODERN, hsts: HSTS_PRELOAD }) },
        ],
      },
      {
        host: 'search.acme.test',
        label: 'Search',
        tags: ['prod'],
        serviceId: search,
        phases: [{ from: now - 85 * DAY, ...site(search1, { ...MODERN, hsts: 'max-age=86400' }) }],
      },
      {
        host: 'partners.acme.test',
        label: 'Partner API',
        tags: ['partners', 'api'],
        serviceId: payments,
        phases: [
          { from: now - 30 * DAY, ...site(partners1, MODERN) },
          { from: now - 4 * DAY, ...site(partners1, { ...LEGACY, maxVersion: 'TLSv1.2' }) },
        ],
      },
      {
        host: 'status.acme.test',
        label: 'Status page',
        tags: ['public'],
        serviceId: storefront,
        phases: [{ from: now - 30 * DAY, ...site(status1, { ...MODERN, hsts: HSTS_PRELOAD }) }],
        live: statusLive,
      },
      {
        host: 'auth.acme.test',
        label: 'Single sign-on',
        tags: ['prod', 'sso'],
        serviceId: storefront,
        phases: [{ from: now - 12 * DAY, ...MODERN, key: auth1.minted.key, cert: auth1.minted.cert, hsts: HSTS_PRELOAD }],
      },
      {
        host: 'dashboards.ops.acme.test',
        label: 'Metrics dashboard',
        tags: ['internal', 'ops'],
        serviceId: null,
        phases: [{ from: now - 60 * DAY, key: dashboards1.minted.key, cert: dashboards1.minted.cert }],
      },
      {
        host: 'old-promo.acme.test',
        label: 'Spring promo site',
        tags: ['marketing'],
        serviceId: null,
        phases: [{ from: now - 80 * DAY, ...site(promo1) }],
      },
      {
        host: 'mail.acme.test',
        port: 993,
        kind: 'tls',
        label: 'IMAP mail',
        tags: ['legacy', 'mail'],
        serviceId: null,
        phases: [{ from: now - 70 * DAY, ...site(mail1, { ...LEGACY, maxVersion: 'TLSv1' }) }],
      },
    ];

    const endpoints = Promise.all(
      stories.map(async (story) => {
        const liveConfig = story.live ?? story.phases[story.phases.length - 1]!;
        const live = await tlsSite(liveConfig);
        sites.push(live);
        const created = await api<Json>('POST', '/certificates', {
          host: story.host,
          port: story.port ?? 443,
          kind: story.kind ?? 'https',
          address: `127.0.0.1:${live.port}`,
          label: story.label,
          tags: story.tags,
          serviceId: story.serviceId,
          scanNow: false,
        });
        await backfill(kit, settings, story, created.endpoint.id, live, liveConfig);
      }),
    );

    // ---------------------------------------------------------------- domains (RDAP and CAA)
    const nameservers = ['ns1.dnsprovider.test', 'ns2.dnsprovider.test'];
    rdap.set(
      'acme.test',
      rdapDomain('acme.test', {
        registered: Date.UTC(2014, 4, 12),
        expires: now + 340 * DAY,
        changed: now - 25 * DAY,
        registrar: 'Brandsafe Registrar, Inc.',
        statuses: ['client delete prohibited', 'client transfer prohibited', 'client update prohibited'],
        nameservers,
        dnssec: true,
      }),
    );
    rdap.set(
      'acme-shop.test',
      rdapDomain('acme-shop.test', {
        registered: Date.UTC(2019, 1, 3),
        expires: now + 12 * DAY + 5 * HOUR,
        changed: now - 300 * DAY,
        registrar: 'Cheapnames LLC',
        statuses: ['client transfer prohibited'],
        nameservers,
        dnssec: false,
      }),
    );
    rdap.set(
      'acme-pay.test',
      rdapDomain('acme-pay.test', {
        registered: Date.UTC(2021, 8, 20),
        expires: now - 32 * DAY,
        changed: now - 2 * DAY,
        registrar: 'Cheapnames LLC',
        statuses: ['redemption period'],
        nameservers: ['ns1.cheapnames-parking.test'],
        dnssec: false,
      }),
    );
    const domainList = [
      { domain: 'acme.test', serviceId: storefront, watchCt: true, allowedIssuers: [PKI] },
      { domain: 'acme-shop.test', serviceId: storefront },
      { domain: 'acme-pay.test', watchCt: false },
    ];
    const domains = Promise.all(
      domainList.map(async (d) => {
        const row = await api<Json>('POST', '/certificates/domains', d);
        await ctx.db.update(certDomains).set({ createdAt: new Date(now - 30 * DAY) }).where(eq(certDomains.id, row.id));
        await checkDomain(ctx, row.id, settings);
        return row.id as string;
      }),
    );
    const [, [acmeId, shopDomainId]] = await Promise.all([endpoints, domains]);

    // ---------------------------------------------------------------- certificate transparency
    // The watches started 30 days ago: older certificates form the baseline, later ones were seen as they were logged.
    let logId = 16_204_118_400;
    const logged = (c: Issued, delay = 4 * MINUTE): CtRecord => ({ id: logId++, issued: { ...c, serial: c.minted.x509.serialNumber.toLowerCase() }, logged: c.notBefore + delay });
    const watchStart = now - 30 * DAY;
    const deployed = [shop1, checkout1, api1, search1, partners1, status1, shop2, www1, auth1, api2].map((c) => logged(c));
    const foreign = (cn: string, issuer: string, at: number, days: number, serialBytes = 16): CtRecord => {
      const serial = randomBytes(serialBytes);
      serial[0] = serial[0]! & 0x7f || 0x11;
      return { id: logId++, issued: { issuerDn: issuer, cn, sans: [cn], notBefore: at - 2 * MINUTE, notAfter: at + days * DAY, serial: serial.toString('hex') }, logged: at };
    };
    const login = foreign('login.acme.test', 'C=GB, O=Quickcert Ltd, CN=Quickcert DV CA', now - 20 * HOUR, 90);
    const staging = foreign('staging.acme.test', issuerDn, now - 2 * DAY - 5 * HOUR, 90);
    const help = foreign('help.acme.test', "C=US, O=Let's Encrypt, CN=R11", now - 3 * DAY - 7 * HOUR, 90, 18);
    const fresh = [help, staging, login];

    ctRecords = deployed.filter((r) => r.logged < watchStart);
    await pollCt(ctx, acmeId!, settings);
    ctRecords = [...deployed, ...fresh];
    await pollCt(ctx, acmeId!, settings);
    // Only the shop's certificates name acme-shop.test: all of them are its baseline.
    await pollCt(ctx, shopDomainId!, settings);

    // pollCt stamps entries "now": date them from when the watch would have picked them up.
    const entries = await ctx.db
      .select({ id: certCtEntries.id, logId: certCtEntries.logId, baseline: certCtEntries.baseline })
      .from(certCtEntries)
      .where(inArray(certCtEntries.domainId, [acmeId!, shopDomainId!]));
    const byId = new Map(ctRecords.map((r) => [r.id, r]));
    for (const e of entries) {
      const r = byId.get(Number(e.logId));
      if (!r) continue;
      const seenAt = e.baseline ? watchStart : Math.min(now - 5 * MINUTE, r.logged + 50 * MINUTE);
      await ctx.db.update(certCtEntries).set({ firstSeenAt: new Date(seenAt) }).where(eq(certCtEntries.id, e.id));
    }
    const helpEntry = entries.find((e) => Number(e.logId) === help.id);
    if (helpEntry) await api('POST', '/certificates/ct/ack', { ids: [helpEntry.id] });
    // The undeployed staging certificate is past its deployment grace period now.
    await announcePending(ctx, settings, acmeId!);

    // Endpoints for the TLS targets of the demo's monitors, if any (the engine would add them later).
    await discover(ctx, settings).catch((err: unknown) => kit.log(`certificate discovery failed: ${String(err)}`));

    return {
      lines: [
        `Certificates: ${stories.length} TLS endpoints on a private demo CA with weeks of history (renewals, a replaced`,
        `              key, a hostname mismatch, weak legacy TLS), 3 domains on RDAP and a CT watch (${kit.baseUrl}/certificates)`,
      ],
      start: () => {
        // Real domains looked up before IANA's registry list came in failed: look them up again.
        void iana.then(async (ok) => {
          if (!ok || stopped) return;
          const rows = await ctx.db.select({ id: certDomains.id, domain: certDomains.domain, lastError: certDomains.lastError, lastCheckedAt: certDomains.lastCheckedAt }).from(certDomains);
          for (const d of rows) {
            if (stopped) return;
            if (!d.domain.endsWith('.test') && (d.lastError || !d.lastCheckedAt)) await checkDomain(ctx, d.id).catch(() => undefined);
          }
        });
      },
      stop: close,
    };
  } catch (err) {
    await close();
    throw err;
  }
};
