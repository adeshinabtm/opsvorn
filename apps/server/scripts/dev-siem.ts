/**
 * Dev server for Cloud SIEM: Opsvorn in memory with a week of Okta, AWS CloudTrail, sshd/sudo/auditd,
 * nginx, Kubernetes audit and Route 53 DNS logs, seven incidents the team already triaged, and an
 * account takeover in progress (see demo-siem.ts for the story). The built-in detection rules run as
 * soon as it starts:
 *
 *   critical signals  page the Security service (on-call: Grace, then Ada)
 *   high signals      notify the Ops webhook channel
 *
 * Every page and notification goes to a webhook receiver inside this script, which prints it.
 *
 *   PORT   port for the UI/API (default 4022)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass (Ada Lovelace, the owner). grace@example.com,
 * alan@example.com and katherine@example.com use the same password. Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { seedSiem, type SiemSeedResult } from './demo-siem';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 4022);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;
const localUrl = `http://127.0.0.1:${port}`;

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
  process.exit(1);
}

// ------------------------------------------------------------------ webhook receiver

const deliveries = new Map<string, number>();
const receiver = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    const name = (req.url ?? '/').replace(/^\/hooks\//, '').split('?')[0] || '?';
    deliveries.set(name, (deliveries.get(name) ?? 0) + 1);
    let title = '';
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
      title = `${body.state ? `[${body.state}] ` : ''}${body.title ?? ''}`;
    } catch {
      title = '(not JSON)';
    }
    console.log(`  webhook → ${name.padEnd(9)} ${title}`);
    res.writeHead(204).end();
  });
});
await new Promise<void>((resolve, reject) => {
  receiver.once('error', reject);
  receiver.listen(0, '127.0.0.1', () => resolve());
});
const hookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks`;

// ------------------------------------------------------------------ seed

let cookie = '';

async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const full = url.startsWith('/api/') ? url : `/api/v1${url}`;
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${full}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${full} -> ${res.status} ${text.slice(0, 300)}`);
  if (full === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

async function seed(): Promise<SiemSeedResult> {
  await api('POST', '/auth/setup', { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  const ada = await api('GET', '/auth/me');
  const person = async (name: string, email: string, role: string, timezone: string) =>
    (await api('POST', '/users', { name, email, role, timezone, password: PASSWORD })).user as Json;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago');
  for (const [user, slug] of [
    [ada, 'ada'],
    [grace, 'grace'],
    [alan, 'alan'],
    [katherine, 'katherine'],
  ] as const) {
    // There is no SMTP server here: page people by webhook instead of email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${hookUrl}/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }
  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${hookUrl}/ops` } });
  return seedSiem({
    ctx,
    api,
    people: { ada: { id: ada.id }, grace: { id: grace.id }, alan: { id: alan.id }, katherine: { id: katherine.id } },
    opsChannelId: ops.id,
    log: (m) => console.log(`  ${m}`),
  });
}

console.log('\n  Seeding a week of security logs …');
const started = Date.now();
let seeded: SiemSeedResult;
try {
  seeded = await seed();
  if (!seeded.pillar) throw new Error('the Cloud SIEM seed failed (see above)');
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  receiver.close();
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
console.log(`  ${seeded.logs.toLocaleString('en-US')} logs in ${((Date.now() - started) / 1000).toFixed(1)} s`);
await opsvorn.start();
seeded.pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (Cloud SIEM dev) is running at ${baseUrl}/security

  ${(seeded.pillar?.lines ?? []).join('\n  ')}

  Sign in:     ${EMAIL} / ${PASSWORD} (Ada; grace@, alan@ and katherine@example.com use the same password)
  Detections:  the rules run every 30 s; the first pass starts in a few seconds
  Paging:      critical signals page Security on-call, high ones notify the Ops channel;
               every delivery is printed below
  Live:        normal traffic every 30 s, an SSH brute force and a scanner about once an hour;
               45 s after start the team begins triaging
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.resolve(seeded.pillar?.stop?.()).catch(() => undefined);
  receiver.close();
  await opsvorn.close().catch(() => undefined);
  const total = [...deliveries].map(([name, n]) => `${name} ${n}`).join(', ');
  if (total) console.log(`  Webhook deliveries: ${total}`);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
