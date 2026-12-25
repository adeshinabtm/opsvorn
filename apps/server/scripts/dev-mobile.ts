/**
 * Mobile RUM and crash reporting dev server: Opsvorn in memory with the mobile demo (Acme Shop for
 * iOS and Android and the React Native "Acme Rewards" app): 14 days of sessions, releases, crashes
 * symbolicated with uploaded dSYMs, R8 mappings and source maps, crash-free rate monitors that page
 * a "Mobile" on-call service, and a live trickle of new sessions posted to the Datadog-compatible
 * intake (POST /api/v2/rum) with each app's client token.
 *
 *   PORT=4042 pnpm --filter @opsvorn/server exec tsx scripts/dev-mobile.ts
 *
 *   PORT  port for the Opsvorn UI/API (default 4042)
 *   HOST  interface to bind (default 127.0.0.1)
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { DemoPillar } from './demo-kit';
import { seedMobileDemo } from './demo-mobile';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const DAY = 24 * 3600_000;

const port = Number(process.env.PORT?.trim() || 4042);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host,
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

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as object, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

// A local webhook receiver stands in for the team's chat: monitor notifications land here.
let hooks = 0;
const hookServer = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    hooks++;
    res.writeHead(204).end();
  });
});
await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
const hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hooks/mobile`;

// ------------------------------------------------------------------ seed

async function seedWorkspace() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev User', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  const schedule = await api('POST', '/schedules', {
    name: 'Mobile on-call',
    description: 'Weekly rotation for the mobile apps.',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(Date.now() - 2 * DAY).toISOString(), participants: [me.id] }],
  });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Mobile paging',
    repeat: 1,
    steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }],
  });
  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  const channel = await api('POST', '/channels', { name: 'Mobile alerts', type: 'webhook', config: { url: hookUrl } });
  return {
    userId: me.id as string,
    shop: await service('Mobile', 'The Acme Shop iOS and Android apps.'),
    rewards: await service('Rewards', 'The Acme Rewards app (React Native).'),
    channelId: channel.id as string,
  };
}

let pillar: DemoPillar;
try {
  const started = Date.now();
  const ws = await seedWorkspace();
  pillar = await seedMobileDemo(ctx, {
    userId: ws.userId,
    serviceIds: { shop: ws.shop, rewards: ws.rewards },
    channelIds: [ws.channelId],
    baseUrl,
    action: 'page',
    log: (message) => console.warn(message),
  });
  console.log(`  Seeded the mobile demo in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  console.error(`\nCould not seed the mobile dev server: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  hookServer.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  hookServer.close();
  process.exit(1);
}
await opsvorn.start();
pillar.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn mobile dev server is running at ${baseUrl}

  Sign in:     ${EMAIL} / ${PASSWORD}
  Mobile:      ${baseUrl}/mobile
  Intake:      POST ${baseUrl}/api/v2/rum (Datadog mobile SDKs; the app's client token as DD-API-KEY)
  Webhooks:    ${hookUrl}

${(pillar.lines ?? []).map((l) => `  ${l}`).join('\n')}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  New sessions keep arriving every 20 seconds. Everything lives in memory (Ctrl+C to stop).
`);

// ------------------------------------------------------------------ shutdown

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.resolve(pillar.stop?.()).catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  hookServer.close();
  if (hooks) console.log(`  ${hooks} webhook notification(s) received.`);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
