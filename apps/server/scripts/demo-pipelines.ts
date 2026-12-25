// Demo data for Observability Pipelines, log archives and the Sensitive Data Scanner.
//
// Three legacy services join the Acme story:
// - an Envoy edge proxy: access logs, Kubernetes health checks every ten seconds, newsletter links
//   that put customer emails in URLs;
// - a PHP billing app: card numbers in charge requests, request payloads dumped at debug level,
//   cloud keys in config dumps, long stack traces, and a "Too many connections" spike between 62
//   and 48 minutes ago (the edge proxy answers 503 meanwhile);
// - a Node.js notification service: emails, phone numbers, a flood of delivery receipts and
//   repeated SMTP warnings.
//
// Their last 75 minutes go through the pipelines during the seed, then a live feed posts them to the
// Datadog logs intake every five seconds. Pipelines drop the probes and billing debug logs, sample
// successful requests, generate request metrics, dedupe and throttle the notification noise; an
// archive keeps everything (dropped events included) and two forwarders send warnings and billing
// logs to a local Splunk HEC and NDJSON endpoint. Once the archive has files, a rehydration brings
// the billing debug logs of the spike back into search. Quota usage and scanner findings get a few
// weeks of history.
//
// Rules and pipelines only touch these three services (and add ownership tags to the shop's
// checkout and payments data), so the other pillars' data stays as it is.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, sql } from 'drizzle-orm';
import { ingestQuotaUsage, sdsFindings } from '../src/db/schema';
import { type ArchiveFileInfo, utcDay } from '../src/shared/pipelines';
import { datadogLog } from '../src/telemetry/intake/datadog';
import { writeLogs } from '../src/telemetry/logs/store';
import { flushPipelines } from '../src/telemetry/pipelines/runtime';
import { pipelinesState } from '../src/telemetry/pipelines/state';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';

type Json = Record<string, any>;
type DdLog = Record<string, unknown> & { timestamp: number };

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BACKFILL_MS = 75 * MINUTE;
/** The backfill's destinations deliver (and the counters are written) once per slice this long. */
const BACKFILL_SLICE_MS = 5 * MINUTE;
const LIVE_MS = 5 * SECOND;
const SPIKE_START_AGO = 62 * MINUTE;
const SPIKE_END_AGO = 48 * MINUTE;
const MINE = 'service:(edge-proxy OR legacy-billing OR notification-service)';
/** Today's edge proxy quota usage after the backfill: the 80% warning fires a few minutes into the demo. */
const EDGE_QUOTA_USED = 0.79;

const errorText = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  // fetch() reports every network failure as "fetch failed"; the cause says which one.
  return err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Random hex digits: fake credentials for the demo destinations. */
const hexOf = (rand: () => number, n: number) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join('');

// ------------------------------------------------------------------ traffic

interface Customer {
  id: string;
  email: string;
  phone: string;
  /** Published test card numbers (Luhn-valid, never real). */
  card: string;
}

const CUSTOMERS: Customer[] = [
  { id: 'CUS-00418273', email: 'jane.okafor@example.com', phone: '+1 415-555-0132', card: '4111 1111 1111 1111' },
  { id: 'CUS-00592044', email: 'liam.novak@example.org', phone: '+1 415-555-0178', card: '5555 5555 5555 4444' },
  { id: 'CUS-00733810', email: 'priya.raman@example.net', phone: '+1 628-555-0104', card: '4242 4242 4242 4242' },
  { id: 'CUS-00815562', email: 'tom.becker@example.com', phone: '+1 415-555-0149', card: '3782 822463 10005' },
  { id: 'CUS-00902317', email: 'sofia.marquez@example.org', phone: '+1 650-555-0121', card: '6011 1111 1111 1117' },
  { id: 'CUS-01038450', email: 'kenji.watanabe@example.com', phone: '+1 415-555-0187', card: '4012 8888 8888 1881' },
  { id: 'CUS-01127799', email: 'amara.diallo@example.net', phone: '+1 628-555-0166', card: '5105 1051 0510 5100' },
  { id: 'CUS-01290035', email: 'oliver.hughes@example.com', phone: '+1 650-555-0193', card: '4000 0566 5566 5556' },
];

const BROWSERS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
  'AcmeShop/4.2.0 (Android 14; Pixel 8)',
];
const PRODUCTS = ['trail-runner-2', 'canvas-tote', 'merino-hoodie', 'ceramic-mug', 'rain-shell', 'wool-socks', 'travel-pack-30', 'desk-lamp'];
const SEARCHES = ['running shoes', 'rain jacket', 'gift card', 'wool socks', 'backpack', 'mug'];
const TEMPLATES = ['order_confirmation', 'order_shipped', 'password_reset', 'weekly_digest', 'invoice_ready'];
const UPSTREAM_HOSTS: Record<string, string> = {
  storefront: '10.0.3.17:8080',
  search: '10.0.3.41:8080',
  cart: '10.0.3.52:8080',
  checkout: '10.0.3.60:8080',
  'legacy-billing': '10.0.9.12:80',
  'notification-service': '10.0.7.41:3000',
  'cdn-origin': '10.0.2.5:8080',
};
const STACK_FRAMES = [
  "vendor/doctrine/dbal/src/Driver/PDO/Connection.php(47): PDO->__construct('mysql:host=db-b...', 'billing', Object(SensitiveParameterValue), Array)",
  'vendor/doctrine/dbal/src/Driver/PDO/MySQL/Driver.php(33): Doctrine\\DBAL\\Driver\\PDO\\Connection->__construct(Object(PDO))',
  'vendor/doctrine/dbal/src/Connection.php(339): Doctrine\\DBAL\\Driver\\PDO\\MySQL\\Driver->connect(Array)',
  'vendor/doctrine/dbal/src/Connection.php(1101): Doctrine\\DBAL\\Connection->connect()',
  "vendor/doctrine/orm/src/Persisters/Entity/BasicEntityPersister.php(750): Doctrine\\DBAL\\Connection->executeQuery('SELECT t0.id AS...', Array, Array)",
  'vendor/doctrine/orm/src/EntityRepository.php(203): Doctrine\\ORM\\Persisters\\Entity\\BasicEntityPersister->load(Array, NULL, NULL, Array, NULL, 1, NULL)',
  'src/Repository/InvoiceRepository.php(88): Doctrine\\ORM\\EntityRepository->findOneBy(Array)',
  "src/Service/InvoiceService.php(142): App\\Repository\\InvoiceRepository->findOpenForCustomer('{customer}')",
  'src/Controller/InvoiceController.php(57): App\\Service\\InvoiceService->currentInvoice(Object(App\\Entity\\Customer))',
  "vendor/symfony/http-kernel/HttpKernel.php(181): App\\Controller\\InvoiceController->show(Object(Symfony\\Component\\HttpFoundation\\Request), '{invoice}')",
  'vendor/symfony/http-kernel/HttpKernel.php(76): Symfony\\Component\\HttpKernel\\HttpKernel->handleRaw(Object(Symfony\\Component\\HttpFoundation\\Request), 1)',
  'vendor/symfony/http-kernel/Kernel.php(197): Symfony\\Component\\HttpKernel\\HttpKernel->handle(Object(Symfony\\Component\\HttpFoundation\\Request), 1, true)',
  'vendor/symfony/runtime/Runner/Symfony/HttpKernelRunner.php(35): Symfony\\Component\\HttpKernel\\Kernel->handle(Object(Symfony\\Component\\HttpFoundation\\Request))',
  'vendor/autoload_runtime.php(29): Symfony\\Component\\Runtime\\Runner\\Symfony\\HttpKernelRunner->run()',
  "public/index.php(5): require_once('/var/www/billin...')",
];

const EDGE = { service: 'edge-proxy', ddsource: 'envoy', ddtags: 'env:prod,team:platform,version:1.30.2,kube_namespace:ingress' };
const BILLING = { service: 'legacy-billing', ddsource: 'php', hostname: 'billing-vm-01', ddtags: 'env:prod,team:billing,version:2.14.3' };
const NOTIFY = { service: 'notification-service', ddsource: 'nodejs', hostname: 'ip-10-0-7-41.ec2.internal', ddtags: 'env:prod,team:growth,version:5.3.1,kube_namespace:messaging' };

/** Deterministic log traffic of the three legacy services. */
class Traffic {
  private readonly r: () => number;
  constructor(
    seed: number,
    private readonly spike: [number, number],
  ) {
    this.r = mulberry32(seed);
  }

  private chance(p: number): boolean {
    return this.r() < p;
  }
  private pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.r() * xs.length)]!;
  }
  private int(min: number, max: number): number {
    return min + Math.floor(this.r() * (max - min + 1));
  }
  private hex(n: number): string {
    let s = '';
    for (let i = 0; i < n; i++) s += Math.floor(this.r() * 16).toString(16);
    return s;
  }
  private chars(n: number, alphabet: string): string {
    let s = '';
    for (let i = 0; i < n; i++) s += alphabet[Math.floor(this.r() * alphabet.length)];
    return s;
  }
  private inSpike(t: number): boolean {
    return t >= this.spike[0] && t < this.spike[1];
  }

  /** Everything logged in (from, to], oldest first. */
  between(from: number, to: number): DdLog[] {
    const out: DdLog[] = [];
    for (let s = Math.floor(from / SECOND) * SECOND + SECOND; s <= to; s += SECOND) this.second(s, out);
    return out.filter((e) => e.timestamp > from && e.timestamp <= to).sort((a, b) => a.timestamp - b.timestamp);
  }

  private second(s: number, out: DdLog[]): void {
    const spike = this.inSpike(s);
    // Edge proxy: a kubelet probe every 10 seconds, ~14 requests a minute.
    if (s % (10 * SECOND) === 0) out.push(this.probe(s + this.int(0, 40)));
    if (this.chance(14 / 60)) out.push(this.request(s + this.int(0, 999), spike));

    // Billing.
    if (this.chance(1 / 60)) this.charge(s + this.int(0, 500), out);
    if (this.chance(0.5 / 60)) out.push(this.invoiceEmail(s + this.int(0, 999)));
    if (this.chance(2 / 60)) out.push(this.payloadDump(s + this.int(0, 999)));
    if (s % (spike ? 10 * SECOND : MINUTE) === 15 * SECOND % (spike ? 10 * SECOND : MINUTE)) out.push(this.poolStats(s + this.int(0, 200), spike));
    if (this.chance((spike ? 3 : 0.3) / 60)) out.push(this.slowQuery(s + this.int(0, 999), spike));
    if (spike && this.chance(4 / 60)) out.push(this.tooManyConnections(s + this.int(0, 999)));
    if (s % (30 * MINUTE) === 7 * MINUTE) out.push(this.configDump(s + 120));

    // Notifications.
    if (this.chance(6 / 60)) out.push(this.emailSent(s + this.int(0, 999)));
    if (this.chance(3 / 60)) out.push(this.smsSent(s + this.int(0, 999)));
    if (this.chance(8 / 60)) out.push(this.receipt(s + this.int(0, 999), 'sendgrid'));
    if (this.chance(8 / 60)) out.push(this.receipt(s + this.int(0, 999), 'twilio'));
    if (s % (2 * MINUTE) === 40 * SECOND) for (let i = this.int(3, 6); i > 0; i--) out.push(this.smtpReset(s + this.int(0, 8000)));
    if (this.chance(1 / 60)) out.push(this.outboundDebug(s + this.int(0, 999)));
  }

  private access(t: number, method: string, path: string, status: number, flags: string, bytesIn: number, bytesOut: number, ms: number, ip: string, ua: string, upstream: string, host: string): DdLog {
    const requestId = `${this.hex(8)}-${this.hex(4)}-4${this.hex(3)}-a${this.hex(3)}-${this.hex(12)}`;
    const upstreamHost = UPSTREAM_HOSTS[upstream] ?? '-';
    const [pathOnly, query] = path.split('?');
    return {
      ...EDGE,
      hostname: host,
      timestamp: t,
      status: status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
      message: `[${new Date(t).toISOString()}] "${method} ${path} HTTP/1.1" ${status} ${flags} ${bytesIn} ${bytesOut} ${ms} ${Math.max(0, ms - 2)} "${ip}" "${ua}" "${requestId}" "shop.acme.test" "${upstreamHost}"`,
      http: {
        method,
        status_code: status,
        url: path,
        url_details: { host: 'shop.acme.test', path: pathOnly, ...(query ? { queryString: Object.fromEntries(new URLSearchParams(query)) } : {}) },
        useragent: ua,
      },
      network: { client: { ip }, bytes_read: bytesIn, bytes_written: bytesOut },
      duration_ms: ms,
      request_id: requestId,
      upstream: { cluster: upstream, host: upstreamHost },
    };
  }

  private probe(t: number): DdLog {
    const pod = Math.floor(t / (10 * SECOND)) % 2 === 0 ? 'k2x8p' : 'm4q7z';
    return this.access(t, 'GET', '/healthz', 200, '-', 0, 2, 1, '10.0.4.12', 'kube-probe/1.29', 'storefront', `edge-proxy-6f7c9-${pod}`);
  }

  private request(t: number, spike: boolean): DdLog {
    const roll = this.r();
    let method = 'GET';
    let path: string;
    let upstream: string;
    if (roll < 0.25) [path, upstream] = ['/', 'storefront'];
    else if (roll < 0.5) [path, upstream] = [`/products/${this.pick(PRODUCTS)}`, 'storefront'];
    else if (roll < 0.62) [path, upstream] = [`/api/search?q=${this.pick(SEARCHES).replace(/ /g, '+')}`, 'search'];
    else if (roll < 0.71) [path, upstream] = ['/api/cart', 'cart'];
    else if (roll < 0.78) [method, path, upstream] = ['POST', '/api/cart/items', 'cart'];
    else if (roll < 0.83) [method, path, upstream] = ['POST', '/api/checkout', 'checkout'];
    else if (roll < 0.91) [path, upstream] = [`/api/billing/invoices/INV-2026-${this.int(10_000, 99_999)}`, 'legacy-billing'];
    else if (roll < 0.94) [path, upstream] = [`/api/newsletter/unsubscribe?email=${this.pick(CUSTOMERS).email}&list=weekly`, 'notification-service'];
    else [path, upstream] = [`/static/app.${this.hex(8)}.js`, 'cdn-origin'];

    let status = method === 'POST' && upstream === 'cart' ? 201 : 200;
    let flags = '-';
    const base: Record<string, [number, number]> = {
      storefront: [20, 140],
      search: [40, 280],
      cart: [15, 90],
      checkout: [150, 650],
      'legacy-billing': [80, 420],
      'notification-service': [20, 80],
      'cdn-origin': [2, 14],
    };
    const [lo, hi] = base[upstream] ?? [20, 100];
    let ms = this.int(lo, hi);
    if (spike && (upstream === 'legacy-billing' || upstream === 'checkout') && this.chance(0.75)) {
      status = 503;
      flags = this.chance(0.5) ? 'UF' : '-';
      ms = this.int(2500, 5000);
    } else if (upstream === 'storefront' && path.startsWith('/products/') && this.chance(0.04)) status = 404;
    else if (upstream === 'legacy-billing' && this.chance(0.05)) status = 401;
    else if (upstream === 'cdn-origin' && this.chance(0.3)) status = 304;
    else if (this.chance(0.005)) status = 429;
    else if (this.chance(0.004)) [status, ms] = [500, this.int(hi, hi * 3)];
    const bytesIn = method === 'POST' ? this.int(180, 900) : 0;
    const bytesOut = status === 304 ? 0 : status >= 400 ? this.int(60, 400) : this.int(400, 32_000);
    const ip = `${this.pick(['203.0.113', '198.51.100', '192.0.2'])}.${this.int(2, 254)}`;
    const host = `edge-proxy-6f7c9-${this.chance(0.5) ? 'k2x8p' : 'm4q7z'}`;
    return this.access(t, method, path, status, flags, bytesIn, bytesOut, ms, ip, this.pick(BROWSERS), upstream, host);
  }

  private billing(t: number, status: string, message: string, attrs: Record<string, unknown> = {}): DdLog {
    return { ...BILLING, timestamp: t, status, message, ...attrs };
  }

  private session(): Record<string, unknown> {
    return { http: { method: 'POST', url: '/billing/charge', request: { headers: { cookie: `PHPSESSID=${this.hex(26)}; remember_me=1`, 'user-agent': 'GuzzleHttp/7.8' } } } };
  }

  private charge(t: number, out: DdLog[]): void {
    const c = this.pick(CUSTOMERS);
    const amount = (this.int(900, 24_900) / 100).toFixed(2);
    out.push(this.billing(t, 'info', `Charge request card=${c.card.replace(/ /g, '')} amount=${amount} currency=USD customer=${c.id}`, { cust_id: c.id, amount: Number(amount), currency: 'USD', gateway: 'braintree', ...this.session() }));
    const done = t + this.int(300, 900);
    if (this.chance(0.94)) out.push(this.billing(done, 'info', `Charge approved txn=ch_${this.hex(14)} customer=${c.id} amount=${amount}`, { cust_id: c.id, amount: Number(amount), currency: 'USD' }));
    else out.push(this.billing(done, 'warn', `Charge declined (insufficient_funds) customer=${c.id} card ending ${c.card.slice(-4)}`, { cust_id: c.id, decline_code: 'insufficient_funds' }));
  }

  private invoiceEmail(t: number): DdLog {
    const c = this.pick(CUSTOMERS);
    const invoice = `INV-2026-${this.int(10_000, 99_999)}`;
    return this.billing(t, 'info', `Invoice ${invoice} emailed to ${c.email}`, { cust_id: c.id, invoice_id: invoice });
  }

  private payloadDump(t: number): DdLog {
    const c = this.pick(CUSTOMERS);
    const payload = { customer: { id: c.id, email: c.email, phone: c.phone }, card: { number: c.card, exp: `0${this.int(1, 9)}/2${this.int(7, 9)}` }, amount: this.int(900, 24_900) / 100, currency: 'USD' };
    return this.billing(t, 'debug', `Request payload: ${JSON.stringify(payload)}`, { cust_id: c.id, ...this.session() });
  }

  private poolStats(t: number, spike: boolean): DdLog {
    const active = spike ? 64 : this.int(6, 22);
    const wait = spike ? this.int(800, 4200) : 0;
    return this.billing(t, 'debug', `PDO pool stats: active=${active} idle=${64 - active} max=64 wait_ms=${wait}`, { db: { pool: { active, idle: 64 - active, max: 64, wait_ms: wait } } });
  }

  private slowQuery(t: number, spike: boolean): DdLog {
    const c = this.pick(CUSTOMERS);
    const ms = spike ? this.int(3000, 9000) : this.int(1100, 2600);
    return this.billing(t, 'warn', `Slow query (${ms} ms): SELECT i.* FROM invoices i JOIN customers c ON c.id = i.customer_id WHERE c.external_id = '${c.id}' ORDER BY i.created_at DESC`, {
      cust_id: c.id,
      db: { statement_ms: ms, table: 'invoices' },
    });
  }

  private tooManyConnections(t: number): DdLog {
    const c = this.pick(CUSTOMERS);
    const invoice = `INV-2026-${this.int(10_000, 99_999)}`;
    const frames = STACK_FRAMES.map((f, i) => `#${i} /var/www/billing/${f.replace('{customer}', c.id).replace('{invoice}', invoice)}`);
    const message = [
      'PHP Fatal error:  Uncaught PDOException: SQLSTATE[HY000] [1040] Too many connections in /var/www/billing/vendor/doctrine/dbal/src/Driver/PDO/Connection.php:47',
      'Stack trace:',
      ...frames,
      `#${frames.length} {main}`,
      '  thrown in /var/www/billing/vendor/doctrine/dbal/src/Driver/PDO/Connection.php on line 47',
    ].join('\n');
    return this.billing(t, 'error', message, { cust_id: c.id, error: { kind: 'PDOException', message: 'SQLSTATE[HY000] [1040] Too many connections' } });
  }

  private configDump(t: number): DdLog {
    // Fake keys in the documented formats, built at run time so the source holds no secret-looking strings.
    const accessKey = `AKIA${'VGLDEMO'}${this.chars(9, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')}`;
    const secretKey = `opsvornDemo${this.chars(31, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/')}`;
    return this.billing(
      t,
      'info',
      `Loaded configuration from /etc/billing/config.php: db_host=db-billing-01.internal db_pool_max=64 aws_region=us-east-1 aws_access_key_id=${accessKey} aws_secret_access_key=${secretKey} s3_bucket=acme-invoices-prod smtp_host=smtp.sendgrid.net`,
      { config: { file: '/etc/billing/config.php', reloaded_by: 'php-fpm' } },
    );
  }

  private notify(t: number, status: string, message: string, attrs: Record<string, unknown>): DdLog {
    return { ...NOTIFY, timestamp: t, status, message, pod_name: 'notification-service-7b9d4-x2k4p', ...attrs };
  }

  private emailSent(t: number): DdLog {
    const c = this.pick(CUSTOMERS);
    const template = this.pick(TEMPLATES);
    const id = `msg_${this.hex(16)}`;
    return this.notify(t, 'info', `Email sent to ${c.email} (template=${template}, provider=sendgrid, message_id=${id})`, { provider: 'sendgrid', template, message_id: id, recipient: c.email });
  }

  private smsSent(t: number): DdLog {
    const c = this.pick(CUSTOMERS);
    const id = `SM${this.hex(32)}`;
    return this.notify(t, 'info', `SMS sent to ${c.phone} (template=otp, provider=twilio, message_id=${id})`, { provider: 'twilio', template: 'otp', message_id: id, to: c.phone });
  }

  private receipt(t: number, provider: 'sendgrid' | 'twilio'): DdLog {
    const roll = this.r();
    const event = roll < 0.85 ? 'delivered' : roll < 0.93 && provider === 'sendgrid' ? 'opened' : roll < 0.97 ? 'bounced' : 'failed';
    const id = provider === 'sendgrid' ? `msg_${this.hex(16)}` : `SM${this.hex(32)}`;
    return this.notify(t, 'info', `Delivery receipt from ${provider}: ${id} ${event}`, { webhook: 'delivery_receipt', provider, event, message_id: id });
  }

  private smtpReset(t: number): DdLog {
    return this.notify(t, 'warn', 'SMTP connection reset by peer (smtp.sendgrid.net:587), retrying in 2s', { provider: 'sendgrid', error: { kind: 'ECONNRESET' } });
  }

  private outboundDebug(t: number): DdLog {
    const token = `demo_${this.hex(28)}`;
    return this.notify(t, 'debug', `Outbound request POST https://api.twilio.example/2010-04-01/Messages.json headers={"Authorization":"Bearer ${token}","Content-Type":"application/x-www-form-urlencoded"}`, {
      provider: 'twilio',
    });
  }
}

// ------------------------------------------------------------------ a local Splunk HEC and NDJSON endpoint

interface Receiver {
  url: string;
  close(): Promise<void>;
}

async function startReceiver(): Promise<Receiver> {
  const server = http.createServer((req, res) => {
    req.on('data', () => undefined);
    req.on('end', () => {
      if (req.url?.startsWith('/services/collector')) res.writeHead(200, { 'content-type': 'application/json' }).end('{"text":"Success","code":0}');
      else if (req.url?.startsWith('/fraud/')) res.writeHead(202).end();
      else res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ------------------------------------------------------------------ history

/** Relative activity at a time of day (UTC), lower on weekends. */
function activity(ts: number): number {
  const d = new Date(ts);
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  const day = 0.35 + 0.65 * Math.exp(-((h - 16) ** 2) / 28);
  return day * ([0, 6].includes(d.getUTCDay()) ? 0.55 : 1);
}

/**
 * A week of hourly scanner findings shaped like what the backfill (from `backfillFrom` on) found,
 * with a leaked-keys incident.
 */
async function findingsHistory(kit: DemoKit, rand: () => number, awsRuleIds: string[], backfillFrom: number): Promise<number> {
  const { ctx } = kit;
  const now = Date.now();
  const thisHour = Math.floor(now / HOUR) * HOUR;
  const found = await ctx.db.select().from(sdsFindings);
  if (!found.length) return 0;
  const profile = new Map<string, { ruleId: string; signal: string; service: string; field: string; count: number; events: number }>();
  for (const r of found) {
    const key = `${r.ruleId}|${r.signal}|${r.service}|${r.field}`;
    const p = profile.get(key) ?? profile.set(key, { ruleId: r.ruleId, signal: r.signal, service: r.service, field: r.field, count: 0, events: 0 }).get(key)!;
    p.count += r.count / (BACKFILL_MS / HOUR);
    p.events += r.events / (BACKFILL_MS / HOUR);
  }
  const rows = new Map<string, typeof sdsFindings.$inferInsert>();
  const base = Math.max(0.35, activity(now));
  for (let h = 1; h < 7 * 24; h++) {
    const hour = thisHour - h * HOUR;
    // The part of the hour before the backfill (whose findings are already counted).
    const uncovered = Math.min(1, Math.max(0, (backfillFrom - hour) / HOUR));
    if (!uncovered) continue;
    const f = (activity(hour) / base) * (0.85 + rand() * 0.3) * uncovered;
    for (const p of profile.values()) {
      const count = Math.round(p.count * f);
      if (count <= 0) continue;
      rows.set(`${hour}|${p.ruleId}|${p.signal}|${p.service}|${p.field}`, {
        hour: new Date(hour),
        ruleId: p.ruleId,
        signal: p.signal,
        service: p.service,
        field: p.field,
        count,
        events: Math.max(1, Math.min(count, Math.round(p.events * f))),
      });
    }
  }
  // Three days ago a deploy logged the billing app's AWS keys on every request for two hours.
  const incident = Math.floor((now - 3 * DAY) / DAY) * DAY + 14 * HOUR;
  for (const [i, extra] of [412, 388].entries()) {
    const hour = incident + i * HOUR;
    for (const ruleId of awsRuleIds) {
      const key = `${hour}|${ruleId}|logs|legacy-billing|message`;
      const row = rows.get(key);
      if (row) {
        row.count = (row.count ?? 0) + extra;
        row.events = (row.events ?? 0) + extra;
      } else rows.set(key, { hour: new Date(hour), ruleId, signal: 'logs', service: 'legacy-billing', field: 'message', count: extra, events: extra });
    }
  }
  const values = [...rows.values()];
  const t = sdsFindings;
  for (let i = 0; i < values.length; i += 500) {
    await ctx.db
      .insert(t)
      .values(values.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [t.hour, t.ruleId, t.signal, t.service, t.field],
        set: { count: sql`${t.count} + excluded.count`, events: sql`${t.events} + excluded.events` },
      });
  }
  return values.length;
}

/**
 * Sets the edge proxy quota so that today's usage (the backfill) is just under its warning
 * threshold, and gives it 30 days of history: busier weekdays, two warnings and a crawler that
 * exceeded it nine days ago.
 */
async function edgeQuotaHistory(kit: DemoKit, rand: () => number, quotaId: string): Promise<void> {
  const { ctx } = kit;
  const now = Date.now();
  const [today] = await ctx.db
    .select()
    .from(ingestQuotaUsage)
    .where(and(eq(ingestQuotaUsage.quotaId, quotaId), eq(ingestQuotaUsage.day, utcDay(now))));
  const used = today?.events ?? 0;
  const limit = Math.max(400, Math.ceil(used / EDGE_QUOTA_USED / 50) * 50);
  await kit.api('PATCH', `/pipelines/quotas/${quotaId}`, { dailyLimit: limit });
  const bytesPerEvent = today?.events ? today.bytes / today.events : 640;
  const midnight = Math.floor(now / DAY) * DAY;
  const rows: Array<typeof ingestQuotaUsage.$inferInsert> = [];
  for (let d = 1; d < 30; d++) {
    const day = midnight - d * DAY;
    const weekend = [0, 6].includes(new Date(day).getUTCDay());
    let share = weekend ? 0.3 + rand() * 0.12 : 0.5 + rand() * 0.24;
    let dropped = 0;
    if (d === 3 || d === 16) share = 0.83 + rand() * 0.1;
    if (d === 9) {
      share = 1.06;
      dropped = Math.round(limit * 0.52);
    }
    const events = Math.round(limit * share);
    rows.push({
      quotaId,
      day: utcDay(day),
      key: '',
      events,
      bytes: Math.round(events * bytesPerEvent),
      droppedEvents: dropped,
      droppedBytes: Math.round(dropped * bytesPerEvent),
      warnedAt: share >= 0.8 ? new Date(day + 13 * HOUR + 12 * MINUTE) : null,
      exceededAt: share >= 1 ? new Date(day + 15 * HOUR + 41 * MINUTE) : null,
    });
  }
  await ctx.db.insert(ingestQuotaUsage).values(rows).onConflictDoNothing();
}

// ------------------------------------------------------------------ the seed

export const seed: DemoSeed = async (kit) => {
  const { api, ctx } = kit;
  const now = Date.now();
  const spike: [number, number] = [now - SPIKE_START_AGO, now - SPIKE_END_AGO];
  const traffic = new Traffic(20_261_214, spike);
  const rand = mulberry32(42);
  const receiver = await startReceiver();
  try {
    // Scanner rules first: nothing below reaches storage unscanned.
    const rule = (body: Json) => api<Json>('POST', '/sensitive-data/rules', body);
    await rule({
      name: 'Credit card numbers',
      libraryId: 'credit_card',
      description: 'PCI DSS: card numbers never reach storage. The last four digits stay for support.',
      signals: ['logs', 'spans'],
      scope: 'service:(legacy-billing OR payments)',
      action: 'mask',
      maskKeep: 4,
    });
    const awsKeys = await rule({ name: 'AWS access key IDs', libraryId: 'aws_access_key', scope: MINE, action: 'redact', replacement: '[REDACTED_AWS_KEY]' });
    const awsSecrets = await rule({ name: 'AWS secret keys', libraryId: 'aws_secret_key', scope: MINE, action: 'redact', replacement: '[REDACTED_AWS_SECRET]' });
    await rule({ name: 'Bearer tokens', libraryId: 'bearer_token', scope: MINE, action: 'redact' });
    await rule({ name: 'Private keys', libraryId: 'private_key', scope: MINE, action: 'redact' });
    await rule({
      name: 'Email addresses',
      libraryId: 'email',
      description: 'GDPR: addresses are replaced by a stable hash, so one customer can still be followed across logs.',
      scope: MINE,
      action: 'hash',
    });
    await rule({
      name: 'Acme customer IDs',
      description: 'Not secret, but tags every log that mentions a customer so data subject requests can find them.',
      pattern: String.raw`\bCUS-[0-9]{8}\b`,
      scope: MINE,
      action: 'tag',
    });
    await rule({ name: 'Phone numbers', libraryId: 'phone', scope: 'service:notification-service', action: 'mask', maskKeep: 2 });
    await rule({ name: 'IBANs', libraryId: 'iban', description: 'Turn on when SEPA payouts launch (BILL-311).', scope: MINE, action: 'mask', enabled: false });

    // Pipelines. The edge proxy's second version (request metrics, 20% sampling) comes after the backfill.
    const pipeline = (body: Json) => api<Json>('POST', '/pipelines', body);
    const probes = { id: 'drop-probes', type: 'exclusion', name: 'Drop kube-probe health checks', query: '@http.useragent:kube-probe*', keepPercent: 0 };
    const sampleOk = (keepPercent: number) => ({
      id: 'sample-success',
      type: 'exclusion',
      name: `Keep ${keepPercent}% of successful requests`,
      query: '@http.status_code:<400',
      keepPercent,
      sampleBy: '@request_id',
    });
    const edge = await pipeline({
      name: 'Edge proxy access logs',
      description: 'Envoy logs every request, health checks included. Errors are always kept.',
      filter: 'service:edge-proxy',
      processors: [probes, sampleOk(50)],
    });
    await pipeline({
      name: 'Legacy billing',
      description: 'The PHP billing app dumps request payloads at debug level: archived (PCI archive), never indexed.',
      filter: 'service:legacy-billing',
      processors: [
        { id: 'drop-debug', type: 'exclusion', name: 'Drop debug logs (archived)', query: 'status:debug', keepPercent: 0 },
        { id: 'strip-cookies', type: 'remove_fields', name: 'Remove session cookies', fields: ['@http.request.headers.cookie'] },
        { id: 'customer-id', type: 'rename_field', name: 'Standard customer attribute', from: '@cust_id', to: '@customer.id' },
        { id: 'cap-traces', type: 'truncate', name: 'Cap PHP stack traces', maxMessageLength: 2000 },
      ],
    });
    await pipeline({
      name: 'Checkout & payments ownership',
      description: 'Team and cost center tags for routing and cost allocation.',
      filter: 'service:(checkout OR payments)',
      processors: [{ id: 'owner', type: 'add_fields', name: 'Team and cost center', tags: { team: 'payments', cost_center: 'cc-1042' } }],
    });
    await pipeline({
      name: 'Payments traces ownership',
      description: 'The same tags on the payments service spans.',
      signal: 'spans',
      filter: 'service:payments',
      processors: [{ id: 'owner', type: 'add_fields', name: 'Team and cost center', tags: { team: 'payments', cost_center: 'cc-1042' } }],
    });
    await pipeline({
      name: 'Order worker: sample consumer logs',
      description: 'Draft: waiting for the payments team to confirm that no monitor reads these logs.',
      filter: 'service:order-worker',
      enabled: false,
      processors: [{ id: 'sample-info', type: 'exclusion', name: 'Keep 25% of info logs', query: 'status:info', keepPercent: 25, sampleBy: '@order_id' }],
    });

    // Quotas. The edge proxy's limit is set once its usage of today is known.
    const edgeQuota = await api<Json>('POST', '/pipelines/quotas', {
      name: 'Edge proxy access logs',
      query: 'service:edge-proxy',
      unit: 'events',
      dailyLimit: 1_000_000,
      warnPercent: 80,
      action: 'sample',
      samplePercent: 10,
      channelIds: [kit.story.opsChannelId],
    });
    await api('POST', '/pipelines/quotas', { name: 'Logs per service', groupBy: 'service', unit: 'bytes', dailyLimit: 2 * 1024 ** 3, warnPercent: 90, action: 'alert', channelIds: [kit.story.opsChannelId] });

    // Destinations.
    const destination = (body: Json) => api<Json>('POST', '/pipelines/destinations', body);
    const archive = await destination({
      name: 'PCI archive',
      type: 'local',
      query: MINE,
      includeDropped: true,
      config: { directory: 'pci-archive', prefix: 'legacy', flushIntervalSeconds: 30, maxFileBytes: 262_144, buffer: { maxEvents: 50_000 } },
    });
    await destination({
      name: 'Splunk (SOC)',
      type: 'splunk_hec',
      query: `${MINE} status:(warn OR error)`,
      config: { url: `${receiver.url}/services/collector/event`, index: 'soc_legacy', sourcetype: 'opsvorn:log', source: 'opsvorn' },
      secrets: { token: `${hexOf(rand, 8)}-${hexOf(rand, 4)}-4${hexOf(rand, 3)}-8${hexOf(rand, 3)}-${hexOf(rand, 12)}` },
    });
    await destination({
      name: 'Fraud analytics (NDJSON)',
      type: 'http',
      query: 'service:legacy-billing',
      config: { url: `${receiver.url}/fraud/ingest`, compression: 'gzip' },
      secrets: { headers: { Authorization: `Bearer demo-${hexOf(rand, 24)}` } },
    });
    await destination({
      name: 'Data lake collector (EU)',
      type: 'otlp',
      enabled: false,
      config: { endpoint: 'https://otel.data-lake.acme.example' },
      secrets: { headers: { Authorization: `Bearer demo-${hexOf(rand, 24)}` } },
    });

    // 75 minutes of history through the pipelines, then the edge proxy's second version and the
    // notification pipeline (the history shows the noise from before it existed).
    const backfilled = await backfill(kit, traffic, now - BACKFILL_MS, now);
    await api('PATCH', `/pipelines/${edge.id}`, {
      processors: [
        probes,
        { id: 'requests', type: 'generate_metrics', name: 'Requests by status', metric: 'edge.requests', measure: 'count', groupBy: ['@http.status_code', '@upstream.cluster'] },
        { id: 'latency', type: 'generate_metrics', name: 'Request duration', metric: 'edge.request.duration', measure: 'distribution', field: '@duration_ms', groupBy: ['@upstream.cluster'] },
        sampleOk(20),
      ],
      note: 'Request metrics from every request before sampling; keep 20% of successful requests',
    });
    await pipeline({
      name: 'Notification noise',
      description: 'Delivery receipts and SMTP retries drown the notification logs.',
      filter: 'service:notification-service',
      processors: [
        { id: 'dedupe-warnings', type: 'dedupe', name: 'Collapse repeated warnings', query: 'status:warn', fields: [], windowSeconds: 60 },
        { id: 'throttle-receipts', type: 'throttle', name: 'Cap delivery receipts', query: '@webhook:delivery_receipt', limit: 5, windowSeconds: 60, groupBy: ['@provider'] },
      ],
    });

    // Write what the backfill counted, then build history from it.
    await flushPipelines(ctx);
    try {
      await edgeQuotaHistory(kit, rand, edgeQuota.id);
      await findingsHistory(kit, rand, [awsKeys.id, awsSecrets.id], now - BACKFILL_MS);
    } catch (err) {
      kit.log(`Pipelines demo: no quota or findings history (${errorText(err)})`);
    }

    const token = await kit.ingestKey('Legacy services (Fluent Bit)');
    return pillar(kit, { traffic, receiver, token, cursor: now, archiveId: archive.id, spike, backfilled });
  } catch (err) {
    await receiver.close();
    throw err;
  }
};

/**
 * Sends the traffic of (from, to] through the pipelines a slice at a time. Pipeline counters and
 * findings are dated by the events' own timestamps; destinations deliver at the end of each slice,
 * and their counters are dated there, so the overview charts the history where it happened rather
 * than as one burst at the end.
 */
async function backfill(kit: DemoKit, traffic: Traffic, from: number, to: number): Promise<number> {
  const { ctx } = kit;
  const state = pipelinesState(ctx);
  let total = 0;
  for (let start = from; start < to; ) {
    const end = Math.min(to, (Math.floor(start / BACKFILL_SLICE_MS) + 1) * BACKFILL_SLICE_MS);
    const records = traffic.between(start, end).map((e) => datadogLog(e, {}, to));
    for (let i = 0; i < records.length; i += 2000) await writeLogs(ctx, records.slice(i, i + 2000));
    total += records.length;
    await state.destinations.flush(5000);
    await flushPipelines(ctx, Date.now(), end === to ? end : end - 1);
    start = end;
  }
  return total;
}

interface Running {
  traffic: Traffic;
  receiver: Receiver;
  token: string;
  cursor: number;
  archiveId: string;
  spike: [number, number];
  backfilled: number;
}

function pillar(kit: DemoKit, run: Running): DemoPillar {
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let busy = false;
  let fellBack = false;

  async function send(events: DdLog[]): Promise<void> {
    try {
      const res = await fetch(`${kit.baseUrl}/api/v2/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'dd-api-key': run.token, 'dd-evp-origin': 'fluent-bit' },
        body: JSON.stringify(events),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (!fellBack) {
        fellBack = true;
        kit.log(`Pipelines demo: live logs go straight to the log store whenever the Datadog intake fails (first failure: ${errorText(err)})`);
      }
      await writeLogs(kit.ctx, events.map((e) => datadogLog(e, {})));
    }
  }

  async function tick(): Promise<void> {
    if (busy || stopped) return;
    busy = true;
    try {
      const to = Date.now();
      const events = run.traffic.between(run.cursor, to);
      run.cursor = to;
      if (events.length) await send(events);
    } catch (err) {
      kit.log(`Pipelines demo: live feed failed: ${errorText(err)}`);
    } finally {
      busy = false;
    }
  }

  /** Once the archive holds the spike, the billing debug logs it dropped come back into search. */
  async function rehydrate(): Promise<void> {
    const [from, to] = [run.spike[0] - 3 * MINUTE, run.spike[1] + 3 * MINUTE];
    for (let i = 0; i < 36 && !stopped; i++) {
      const files = await kit.api<ArchiveFileInfo[]>('GET', `/pipelines/destinations/${run.archiveId}/files?limit=200`);
      if (files.some((f) => Date.parse(f.minTs) <= from) && files.some((f) => Date.parse(f.maxTs) >= to)) break;
      await sleep(5 * SECOND);
    }
    if (stopped) return;
    await kit.api('POST', '/pipelines/rehydrations', {
      name: 'Billing debug logs during the 503 spike',
      destinationId: run.archiveId,
      from,
      to,
      query: 'service:legacy-billing',
      onlyDropped: true,
      maxEvents: 20_000,
      expiresInDays: 7,
    });
  }

  return {
    lines: [
      'Pipelines:    6 pipelines (1 disabled), 2 ingest quotas, a PCI archive and 3 forwarders cut and route the logs',
      '              of 3 legacy services: an edge proxy, a billing app and a notification service (/pipelines)',
      'Sensitive:    9 scanner rules mask cards, hash emails and redact cloud keys and tokens (/sensitive-data)',
    ],
    start() {
      timer = setInterval(() => void tick(), LIVE_MS);
      void tick();
      void rehydrate().catch((err) => kit.log(`Pipelines demo: the rehydration could not start: ${errorText(err)}`));
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      await run.receiver.close();
    },
  };
}
