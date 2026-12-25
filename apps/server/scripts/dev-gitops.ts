/**
 * Runs Opsvorn in memory with config-as-code data, for working on /config-as-code:
 *
 *   PORT=4041 pnpm --filter @opsvorn/server exec tsx scripts/dev-gitops.ts
 *
 * - the demo's config-as-code story (scripts/demo-gitops.ts): examples/opsvorn-config as a directory
 *   source with four syncs of history, the resources it manages and one monitor that drifted;
 * - "platform-config", a GitHub source served by a local fake of the GitHub API. Its first commit
 *   was approved and applied; the second one waits for approval (an update, a create and a prune);
 * - a manual `opsvornctl apply` (resources managed by code but outside of any source).
 *
 * Nothing leaves 127.0.0.1: the fake answers health checks, webhooks and the GitHub API calls.
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 4041)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { writeTarGz } from '../src/gitops/tar';
import { errorMessage } from '../src/lib/util';
import type { DemoKit } from './demo-kit';
import { seed } from './demo-gitops';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const REPO = 'acme/platform-config';

const port = Number(process.env.PORT?.trim() || 4041);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ local fake

/** Commits of the fake GitHub repository: sha -> message and files. */
const commits = new Map<string, { message: string; author: string; files: Record<string, string> }>();
let head = '';
const deliveries: Record<string, number> = {};

const fake = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://fake.local');
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  req.resume();
  req.on('end', () => {
    if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
      const name = url.pathname.slice('/hooks/'.length);
      deliveries[name] = (deliveries[name] ?? 0) + 1;
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/api/health') return json(200, { status: 'ok', version: '2.14.0', database: 'ok' });
    if (url.pathname === '/api/search') return json(200, { query: url.searchParams.get('q'), results: 24 });
    let m = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/commits\/(.+)$/);
    if (m) {
      const c = m[1] === REPO && decodeURIComponent(m[2]!) === 'main' ? commits.get(head) : undefined;
      if (!c) return json(404, { message: 'Not Found' });
      return json(200, { sha: head, commit: { message: c.message, author: { name: c.author, email: 'dev@example.com' } } });
    }
    m = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/tarball\/([0-9a-f]+)$/);
    const c = m ? commits.get(m[3]!) : undefined;
    if (m && c) {
      res.writeHead(200, { 'content-type': 'application/x-gzip' });
      const prefix = `${m[1]}-${m[2]}-${m[3]!.slice(0, 7)}/`;
      res.end(writeTarGz(Object.entries(c.files).map(([p, content]) => ({ path: prefix + p, content }))));
      return;
    }
    json(404, { message: 'Not Found' });
  });
});
await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

function push(message: string, author: string, files: Record<string, string>): string {
  const sha = createHash('sha1').update(`${head}\0${message}\0${JSON.stringify(files)}`).digest('hex');
  commits.set(sha, { message, author, files });
  head = sha;
  return sha;
}

const doc = (kind: string, name: string, spec: string, labels = 'team: search') =>
  `apiVersion: opsvorn.com/v1\nkind: ${kind}\nmetadata:\n  name: ${name}\n  labels: { ${labels} }\nspec:\n${spec.replace(/^/gm, '  ')}\n`;
const searchService = doc('Service', 'search-api', 'name: Search API\ndescription: Product search and autocomplete.\nescalationPolicy: payments-escalation');
const searchLatency = (budget: number, interval: number) =>
  doc(
    'Monitor',
    'search-api-latency',
    `name: Search API response time\ntype: http\nintervalSeconds: ${interval}\nseverity: warning\nservice: search-api\ntags: [team:search]\n` +
      `config:\n  url: ${fakeUrl}/api/search?q=boots\n  expectedStatus: 200-299\n  assertions:\n    - { source: latency, operator: lt, target: ${budget} }`,
  );
const legacyPing = doc('Monitor', 'search-legacy-ping', `name: Legacy search ping\ntype: http\nintervalSeconds: 300\nservice: search-api\nconfig:\n  url: ${fakeUrl}/api/health`);
const reindex = doc('Monitor', 'search-reindex-heartbeat', 'name: Search reindex\ntype: heartbeat\nintervalSeconds: 3600\nseverity: warning\nservice: search-api\nconfig:\n  graceSeconds: 900');
const README = '# platform-config\n\nOpsvorn configuration of the platform teams. Synced by Opsvorn from `opsvorn/`.\n';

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
async function call<T = Json>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: { ...(cookie ? { cookie } : {}), ...headers } });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}
const api = <T = Json>(method: string, url: string, body?: unknown) => call<T>(method, url, body);

let seededIn = 0;
let lines: string[] = [];
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Opsvorn Dev' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${fakeUrl}/hooks/ops` } });

  const started = Date.now();
  const person = { id: String(me.id), name: String(me.name), email: EMAIL };
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: fakeUrl,
    cachePort: 0,
    start: started,
    story: {
      people: { ada: person, grace: person, alan: person, katherine: person },
      services: { checkout: '', payments: '', search: '' },
      statusPage: { id: '', component: () => '' },
      opsChannelId: String(ops.id),
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  };
  lines = (await seed(kit))?.lines ?? [];
  seededIn = Date.now() - started;

  // A GitHub source that waits for approval: the first commit was approved, the second one waits.
  push('Add the search team service and monitors', 'Grace Hopper', {
    'README.md': README,
    'opsvorn/search.yaml': [searchService, searchLatency(800, 60), legacyPing].join('---\n'),
  });
  const { source } = await api<{ source: Json }>('POST', '/gitops/sources', {
    name: 'platform-config',
    type: 'github',
    config: { repo: REPO, branch: 'main', path: 'opsvorn', apiUrl: fakeUrl },
    token: 'dev-token-not-a-real-one',
    webhookSecret: 'dev-webhook-secret',
    autoApply: false,
    prune: true,
    pollMinutes: 15,
    notifyChannelIds: [ops.id],
  });
  const first = await api<{ result: Json }>('POST', `/gitops/sources/${source.id}/sync`, {});
  if (first.result.planId) await api('POST', '/gitops/apply', { planId: first.result.planId });
  push('Tighten the search latency budget, add the reindex heartbeat and retire the legacy ping', 'Alan Turing', {
    'README.md': README,
    'opsvorn/search.yaml': [searchService, searchLatency(500, 30), reindex].join('---\n'),
  });
  await api('POST', `/gitops/sources/${source.id}/sync`, {});

  // Applied by hand with opsvornctl: managed by code, but not by a source.
  await call(
    'POST',
    '/gitops/apply',
    {
      yaml: doc(
        'Monitor',
        'nightly-backup',
        'name: Nightly database backup\ntype: heartbeat\nintervalSeconds: 86400\nseverity: high\ntags: [team:platform, backups]\nconfig:\n  graceSeconds: 3600',
        'team: platform',
      ),
      commit: 'a41c9e2',
    },
    { 'x-opsvorn-client': 'opsvornctl/0.1.0' },
  );
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  fake.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  fake.close();
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (config as code dev) is running at ${baseUrl}/config-as-code

  Sign in:  ${EMAIL} / ${PASSWORD}
  Fake:     ${fakeUrl}  (health checks, webhooks and the GitHub API of ${REPO})
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
${lines.map((l) => `  ${l}`).join('\n')}
  The demo seed took ${(seededIn / 1000).toFixed(1)} s.
  "platform-config" (GitHub) has a plan waiting for approval; "nightly-backup" was applied with opsvornctl.

  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  fake.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
