/**
 * Node.js SDK dev server: Opsvorn in memory with an ingest key, plus the two example services from
 * packages/sdk-node/examples running with the real SDK (@opsvorn/sdk-node) and a steady stream of
 * traffic through them:
 *
 * - storefront (ES modules, Express 5, winston) on 14008, started with `--import @opsvorn/sdk-node/register`
 * - inventory (CommonJS, Fastify 5, pino) on 14108, started with `-r @opsvorn/sdk-node/register`,
 *   backed by a fresh PostgreSQL database when one is reachable (an in-memory store otherwise)
 *
 * Everything shown in Opsvorn (distributed traces, DB spans, code origin, logs linked to traces, error
 * issues, custom and runtime metrics) is produced by the SDK; nothing is synthetic. Both services
 * also run with continuous CPU profiling on; a server without the Pyroscope-style /ingest endpoint
 * answers 404, and each service then prints one notice and stops profiling.
 *
 *   PORT=4008 pnpm --filter @opsvorn/server exec tsx scripts/dev-sdk-node.ts
 *
 *   PORT              port for the Opsvorn UI/API (default 4008)
 *   HOST              interface to bind (default 127.0.0.1)
 *   STOREFRONT_PORT   default 14008
 *   INVENTORY_PORT    default 14108
 *   SDK_PG_URL        PostgreSQL server to create the inventory database on (default postgres:///postgres?host=/tmp);
 *                     set it to "none" to use the in-memory store
 *   SDK_TRAFFIC       requests per second sent through the storefront (default 3, 0 for none)
 *
 * Stop it with Ctrl+C: the services flush their telemetry and the database is dropped.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const SDK_DIR = fileURLToPath(new URL('../../../packages/sdk-node/', import.meta.url));

/** The port in the environment variable `name`, or `fallback` when it is unset. */
function portFrom(name: string, fallback: number): number {
  const value = Number(process.env[name]?.trim() || fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    console.error(`${name} must be a number between 1 and 65535 (got "${process.env[name]}")`);
    process.exit(1);
  }
  return value;
}

const port = portFrom('PORT', 4008);
const storefrontPort = portFrom('STOREFRONT_PORT', 14008);
const inventoryPort = portFrom('INVENTORY_PORT', 14108);
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const pgUrl = process.env.SDK_PG_URL?.trim() || 'postgres:///postgres?host=/tmp';
const trafficRate = Math.min(50, Math.max(0, Number(process.env.SDK_TRAFFIC ?? 3) || 0));
const DB_NAME = 'opsvorn_sdk_node_dev';

interface Database {
  url: string;
  drop(): Promise<void>;
}

// Everything shutdown() cleans up, declared up front so that Ctrl+C works at any point during startup.
let stopping = false;
let trafficTimer: NodeJS.Timeout | undefined;
let db: Database | undefined;
const children: ChildProcess[] = [];

const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;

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
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

let ingestKey: string;
try {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Dev User', email: EMAIL, password: PASSWORD, orgName: 'Opsvorn Outfitters' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  const cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const key = await app.inject({ method: 'POST', url: '/api/v1/ingest-keys', payload: { name: 'Node.js SDK (dev)' }, headers: { cookie } });
  if (key.statusCode >= 400) throw new Error(`creating the ingest key failed: ${key.body}`);
  ingestKey = String((key.json() as { token: string }).token);
} catch (err) {
  console.error(`Could not set up the dev workspace: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

// ------------------------------------------------------------------ database

/** A fresh database for the inventory service, or undefined when no PostgreSQL server is reachable. */
async function createDatabase(): Promise<Database | undefined> {
  if (pgUrl === 'none') return undefined;
  const admin = new pg.Client({ connectionString: pgUrl, connectionTimeoutMillis: 3000 });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DB_NAME}`);
  } catch (err) {
    console.warn(`  PostgreSQL is not reachable at ${pgUrl} (${errorMessage(err)}); the inventory uses its in-memory store.`);
    await admin.end().catch(() => undefined);
    return undefined;
  }
  const url = new URL(pgUrl);
  url.pathname = `/${DB_NAME}`;
  return {
    url: url.toString(),
    async drop() {
      try {
        await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
      } finally {
        await admin.end().catch(() => undefined);
      }
    },
  };
}

db = await createDatabase();

// ------------------------------------------------------------------ the example services

interface Service {
  name: string;
  url: string;
}

/** The environment without any SDK, OpenTelemetry, Datadog or tsx settings. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(OPSVORN_|OTEL_|DD_)/.test(k) || k === 'NODE_OPTIONS' || k === 'DATABASE_URL' || k === 'PORT') continue;
    env[k] = v;
  }
  return env;
}

/** Starts an example with the SDK preloaded; resolves once it prints "listening on". */
function startService(name: string, args: string[], env: Record<string, string>): Promise<Service> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: SDK_DIR, env: { ...cleanEnv(), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    let out = '';
    let started = false;
    const onData = (chunk: string) => {
      if (started) {
        // Keep the SDK's own notices (prefixed with [opsvorn]); the services' JSON logs go to Opsvorn.
        for (const line of chunk.split('\n')) if (line.startsWith('[opsvorn]')) console.log(`  ${name}: ${line}`);
        return;
      }
      out += chunk;
      const m = /listening on (http:\/\/[\d.]+:\d+)/.exec(out);
      if (m) {
        started = true;
        resolve({ name, url: m[1]! });
      }
    };
    child.stdout!.setEncoding('utf8').on('data', onData);
    child.stderr!.setEncoding('utf8').on('data', onData);
    child.once('exit', () => {
      if (!started) reject(new Error(`${name} exited with code ${child.exitCode} before listening:\n${out.slice(-2000)}`));
      else if (!stopping) console.warn(`  ${name} exited unexpectedly (code ${child.exitCode})`);
    });
  });
}

const sdkEnv = (service: string, version: string) => ({
  OPSVORN_ENDPOINT: `http://127.0.0.1:${port}`,
  OPSVORN_INGEST_KEY: ingestKey,
  OPSVORN_SERVICE: service,
  OPSVORN_ENV: 'dev',
  OPSVORN_VERSION: version,
  OPSVORN_PROFILING: 'true',
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
});

let inventory: Service;
let storefront: Service;
try {
  inventory = await startService('inventory', ['-r', '@opsvorn/sdk-node/register', 'examples/inventory.cjs'], {
    ...sdkEnv('inventory', '2.3.1'),
    PORT: String(inventoryPort),
    RESTOCK_INTERVAL_MS: '15000',
    ...(db ? { DATABASE_URL: db.url } : {}),
  });
  storefront = await startService('storefront', ['--import', '@opsvorn/sdk-node/register', 'examples/storefront.mjs'], {
    ...sdkEnv('storefront', '1.8.0'),
    PORT: String(storefrontPort),
    INVENTORY_URL: inventory.url,
  });
} catch (err) {
  console.error(`\nCould not start the example services: ${errorMessage(err)}`);
  await shutdown(1);
  throw err;
}

// ------------------------------------------------------------------ traffic

const SKUS = ['SKU-1001', 'SKU-1002', 'SKU-1003', 'SKU-1004', 'SKU-1005', 'SKU-1006'];
const stats = { requests: 0, failed: 0 };

async function call(url: string, init?: RequestInit): Promise<void> {
  stats.requests++;
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    await res.arrayBuffer();
    if (res.status >= 500) stats.failed++;
  } catch {
    stats.failed++;
  }
}

/** One visitor action, weighted towards browsing; a few hit the deliberate bugs and the slow report. */
function visit(): Promise<void> {
  const r = Math.random();
  const sf = storefront.url;
  if (r < 0.25) return call(`${sf}/`);
  if (r < 0.55) return call(`${sf}/products/${pick(SKUS)}`);
  if (r < 0.58) return call(`${sf}/products/SKU-${9000 + Math.floor(Math.random() * 999)}`);
  if (r < 0.95) {
    const coupon = Math.random() < 0.3 ? pick(['WELCOME10', 'SPRING25', 'WELCOME10', 'SPRING25', 'FREESHIP']) : undefined;
    const body = { sku: pick(SKUS), quantity: 1 + Math.floor(Math.random() * 3), coupon, currency: pick(['USD', 'USD', 'EUR']) };
    return call(`${sf}/checkout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  if (r < 0.98) return call(`${sf}/slow`);
  return call(`${inventory.url}/reports/slow`);
}

function startTraffic() {
  if (!trafficRate) return;
  const tick = () => {
    void visit();
    trafficTimer = setTimeout(tick, (1000 / trafficRate) * (0.5 + Math.random()));
  };
  tick();
}

// A first burst so every page has data straight away.
const started = Date.now();
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let i = 0; i < 15; i++) await visit();
}));
startTraffic();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn Node.js SDK dev server is running at ${baseUrl}

  Sign in:      ${EMAIL} / ${PASSWORD}
  Services:     ${baseUrl}/apm/services/storefront  and  ${baseUrl}/apm/services/inventory (Runtime tab)
  Get started:  ${baseUrl}/data-sources?source=sdk-node
  storefront:   ${storefront.url}  (ESM, Express 5, winston; --import @opsvorn/sdk-node/register)
  inventory:    ${inventory.url}  (CJS, Fastify 5, pino, ${db ? `PostgreSQL database ${DB_NAME}` : 'in-memory store'}; -r @opsvorn/sdk-node/register)
  Ingest key:   ${ingestKey}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Sent ${stats.requests} requests in ${((Date.now() - started) / 1000).toFixed(1)}s; ${trafficRate ? `about ${trafficRate} more per second keep coming` : 'no further traffic (SDK_TRAFFIC=0)'}.
  Everything lives in memory (Ctrl+C to stop).
`);

// ------------------------------------------------------------------ shutdown

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => {
    for (const child of children) child.kill('SIGKILL');
    process.exit(1);
  }, 15_000);
  force.unref();
  clearTimeout(trafficTimer);
  // The services flush their telemetry on SIGTERM; give them a few seconds.
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((res) => child.once('exit', res));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
      await exited;
      clearTimeout(timer);
    }),
  );
  await opsvorn.close().catch(() => undefined);
  await db?.drop().catch((err: unknown) => console.warn(`  Could not drop ${DB_NAME}: ${errorMessage(err)}`));
  process.exit(code);
}
