/**
 * Dev server for Code Security: Opsvorn in memory with the code security demo (`demo-codesec.ts`):
 * acme/checkout (TypeScript) and acme/payments (Go) with three weeks of scans, a Semgrep SARIF
 * import, triage by Grace, Ada and Katherine, and a pull request whose gate fails. Synthetic APM
 * traffic for the web-frontend and payments services marks findings in code that serves requests
 * as reachable. A local webhook sink stands in for the ops channel and prints every notice it gets.
 *
 *   PORT  port for the UI/API (default 4049)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';
import { seed } from './demo-codesec';
import type { DemoKit, DemoPillar } from './demo-kit';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MIN = 60_000;

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const port = Number(process.env.PORT?.trim() || 4049);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ webhook sink

const sink = http.createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c: string) => {
    if (body.length < 1_000_000) body += c;
  });
  req.on('end', () => {
    let line = body.replace(/\s+/g, ' ').slice(0, 200);
    try {
      const j = JSON.parse(body) as Json;
      line = String(j.text ?? j.title ?? j.summary ?? j.event ?? j.type ?? line).replace(/\s+/g, ' ').slice(0, 200);
    } catch {
      // not JSON: print the start of the body
    }
    console.log(`  [ops webhook] ${line}`);
    res.writeHead(204).end();
  });
});
const sinkPort = await new Promise<number>((resolve, reject) => {
  sink.once('error', reject);
  sink.listen(0, '127.0.0.1', () => resolve((sink.address() as AddressInfo).port));
});
const sinkUrl = `http://127.0.0.1:${sinkPort}`;

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host: '127.0.0.1',
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app, ctx } = opsvorn;

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: cookie ? { cookie } : {},
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  if (url === '/api/v1/auth/setup') cookie = String(res.headers['set-cookie'] ?? '').split(';')[0]!;
  return (res.body ? res.json() : {}) as T;
}

// ------------------------------------------------------------------ production traffic

/** Server spans per minute for the routes the demo repositories implement (no traffic: no reachability). */
const ROUTES: Array<{ service: string; resource: string; perMinute: number; attributes: Record<string, unknown> }> = [
  { service: 'web-frontend', resource: 'GET /search', perMinute: 6, attributes: { 'http.request.method': 'GET', 'http.route': '/search', 'http.response.status_code': 200 } },
  { service: 'web-frontend', resource: 'POST /api/login', perMinute: 2, attributes: { 'http.request.method': 'POST', 'http.route': '/api/login', 'http.response.status_code': 200 } },
  { service: 'web-frontend', resource: 'GET /api/health', perMinute: 1, attributes: { 'http.request.method': 'GET', 'http.route': '/api/health', 'http.response.status_code': 200 } },
  {
    service: 'payments',
    resource: 'payments.v1.PaymentService/Charge',
    perMinute: 3,
    attributes: { 'rpc.system': 'grpc', 'rpc.service': 'payments.v1.PaymentService', 'rpc.method': 'Charge', 'rpc.grpc.status_code': 0 },
  },
  { service: 'payments', resource: 'GET /health', perMinute: 1, attributes: { 'http.request.method': 'GET', 'http.route': '/health', 'http.response.status_code': 200 } },
];

function traffic(fromMs: number, toMs: number): SpanInput[] {
  const spans: SpanInput[] = [];
  for (let t = fromMs; t < toMs; t += MIN) {
    for (const r of ROUTES) {
      for (let i = 0; i < r.perMinute; i++) {
        spans.push({
          traceId: randomBytes(16).toString('hex'),
          spanId: randomBytes(8).toString('hex'),
          service: r.service,
          name: r.resource,
          resource: r.resource,
          kind: 'server',
          startUs: Math.round(t + Math.random() * MIN) * 1000,
          durationUs: Math.round(2_000 + Math.random() * 40_000),
          status: 'unset',
          env: 'prod',
          host: `${r.service}-${(i % 2) + 1}`,
          attributes: r.attributes,
          resourceAttributes: { 'service.name': r.service, 'deployment.environment': 'prod' },
          events: [],
          links: [],
        });
      }
    }
  }
  return spans;
}

let trafficTimer: NodeJS.Timeout | undefined;
let trafficUntil = Date.now() - MIN;

async function sendTraffic(): Promise<void> {
  const to = Date.now() - MIN;
  if (to <= trafficUntil) return;
  await writeSpans(ctx, traffic(trafficUntil, to));
  trafficUntil = to;
}

// ------------------------------------------------------------------ seed

let pillar: DemoPillar | undefined;
let seconds = '';

async function setup(): Promise<void> {
  await api('POST', '/api/v1/auth/setup', { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  const ada = await api('GET', '/auth/me');
  const person = async (name: string, email: string, role: string) => (await api('POST', '/users', { name, email, role, password: PASSWORD })).user as Json;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder');
  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  const policy = await api('POST', '/escalation-policies', { name: 'Ops default', repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'channel', id: ops.id }] }] });
  const service = (name: string, description: string) => api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  await service('Storefront', 'Public website and sign-in.');
  const checkout = await service('Checkout', 'Cart and order APIs.');
  const payments = await service('Payments', 'Card processing and refunds.');
  const search = await service('Search', 'Product search API.');

  // An hour of production traffic before the first context refresh.
  trafficUntil = Date.now() - 61 * MIN;
  await sendTraffic();

  const who = (u: Json) => ({ id: String(u.id), name: String(u.name), email: String(u.email) });
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: Date.now(),
    story: {
      people: { ada: who(ada), grace: who(grace), alan: who(alan), katherine: who(katherine) },
      services: { checkout: checkout.id, payments: payments.id, search: search.id },
      statusPage: { id: '', component: () => '' },
      opsChannelId: ops.id,
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (m) => console.log(`  ${m}`),
  };
  const t0 = performance.now();
  pillar = await seed(kit);
  seconds = ((performance.now() - t0) / 1000).toFixed(1);
}

console.log('\n  Seeding the code security demo …');
try {
  await setup();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
pillar?.start?.();
trafficTimer = setInterval(() => {
  sendTraffic().catch((err: unknown) => console.error(`  Traffic failed: ${errorMessage(err)}`));
}, MIN);
trafficTimer.unref();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
const cli = path.relative(process.cwd(), path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../tools/opsvorn-scan/opsvorn-scan.mjs'));
console.log(`
  Opsvorn (Code security dev) is running at ${baseUrl}/code-security   (seeded in ${seconds} s)

  Sign in:     ${EMAIL} / ${PASSWORD}
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}
  Traffic:     web-frontend and payments send production spans every minute
  Webhooks:    the ops channel gets a notice for the reachable critical finding about 45 s after start
  CLI:         create a CI key on ${baseUrl}/code-security/setup, then
               OPSVORN_URL=${baseUrl} OPSVORN_API_KEY=<key> node ${cli} <path>
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  clearInterval(trafficTimer);
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  sink.closeAllConnections();
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
