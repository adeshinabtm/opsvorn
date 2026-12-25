/**
 * Dev server for rightsizing (resource optimization): Opsvorn in memory with the cost demo's bills
 * (scripts/demo-cost.ts, so savings use billed node prices) and the rightsizing demo
 * (scripts/demo-rightsizing.ts): the Acme shop's prod cluster with 14 days of usage, container and
 * replica recommendations, node pools, a verified change, a change being watched, a draft pull
 * request, a dry run, policies and a repository snapshot. Regression notices of applied changes go
 * to a local webhook that prints what it receives; on-call services named Checkout, Payments and
 * Search take the pages.
 *
 *   PORT   port for the UI/API (default 4051)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { seedCost } from './demo-cost';
import { describeRightsizingSeed, seedRightsizing, type RightsizingSeedResult } from './demo-rightsizing';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const SERVICES = ['Checkout', 'Payments', 'Search', 'Storefront', 'Platform'];

const port = Number(process.env.PORT?.trim() || 4051);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;
const localUrl = `http://127.0.0.1:${port}`;

// ------------------------------------------------------------------ webhook sink

const sink = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk: Buffer) => (body += chunk.toString()));
  req.on('end', () => {
    try {
      const msg = JSON.parse(body) as { title?: string; text?: string; url?: string };
      console.log(`  [ops webhook] ${msg.title ?? '(no title)'}${msg.text ? `: ${msg.text}` : ''}`);
    } catch {
      console.log(`  [ops webhook] ${body.slice(0, 200)}`);
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}/ops`;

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

/** Paths without /api/ get the /api/v1 prefix (like the demo's api helper). */
async function api<T = Record<string, any>>(method: string, url: string, body?: unknown): Promise<T> {
  const full = url.startsWith('/api/') ? url : `/api/v1${url}`;
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${full}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${full} -> ${res.status} ${text.slice(0, 300)}`);
  if (full === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

let result = null as RightsizingSeedResult | null;

async function seed(): Promise<string[]> {
  const { user } = await api<{ user: { id: string; name: string } }>('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  for (const name of SERVICES) await api('POST', '/services', { name });
  const channel = await api<{ id: string }>('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: sinkUrl } });
  const cost = await seedCost({ ctx, api, channelId: channel.id, log: (m) => console.warn(`  ${m}`) });
  result = await seedRightsizing({ ctx, userId: user.id, userName: user.name, channelIds: [channel.id], log: (m) => console.warn(`  ${m}`) });
  console.log(`  Seeded in ${((cost.ms + result.ms) / 1000).toFixed(1)} s (bills ${(cost.ms / 1000).toFixed(1)} s, rightsizing ${(result.ms / 1000).toFixed(1)} s)`);
  return describeRightsizingSeed(result, `${baseUrl}/optimization`);
}

console.log('\n  Seeding bills and the shop cluster …');
let summary: string[];
try {
  summary = await seed();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  result?.restore();
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (rightsizing dev) is running at ${baseUrl}/optimization

  Sign in:      ${EMAIL} / ${PASSWORD}
  Rightsizing:  ${summary[0]}
                ${summary[1]}
  Ops webhook:  ${sinkUrl} (regression notices are printed here)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  result?.restore();
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
