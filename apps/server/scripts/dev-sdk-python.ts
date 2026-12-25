/**
 * `scripts/dev-sdk-python.ts` runs Opsvorn in memory with two Python services instrumented by the
 * Opsvorn Python SDK (`sdks/python`), for working on the SDK and the screens it feeds:
 *
 * - "pricing" (14109): standard library only (wsgiref, sqlite3, logging), a slow inventory report
 *   and an occasional ZeroDivisionError with interesting local variables;
 * - "checkout" (14009): Flask when the interpreter has Flask (plain WSGI otherwise), pricing every
 *   cart line through pricing with urllib, so traces cross both services;
 * - a traffic loop against both.
 *
 * The services start through the launcher (`python -m opsvorn_sdk`, which is what the `opsvorn-run`
 * console script runs), with OPSVORN_GIT_REPOSITORY_URL / OPSVORN_GIT_COMMIT_SHA set so stack frames
 * and code origin link to the repository. Nothing is written to disk. Stop it with Ctrl+C; the
 * services stop with it.
 *
 *   PORT              port for the UI/API (default 4009)
 *   HOST              interface to bind (default 127.0.0.1)
 *   OPSVORN_PYTHON      Python interpreter for the services (default python3), for example a
 *                     virtualenv's bin/python with Flask installed
 *   CHECKOUT_PORT     default 14009
 *   PRICING_PORT      default 14109
 *   DEV_SDK_PYTHON_VERBOSE=1  print the services' own output
 *   DEV_SDK_PYTHON_SERVICES=0 start only Opsvorn (no example services, no traffic), to point your
 *                     own apps at it with the ingest key it prints
 *
 * Build the web app first (`pnpm build`), then:
 *   pnpm --filter @opsvorn/server exec tsx scripts/dev-sdk-python.ts
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { pythonSdkDir, pythonWheel } from '../src/sdk/python';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const ENV = 'prod';
/** Used when the checkout has no `origin` remote: links then show the URL shape, not real code. */
const FALLBACK_REPOSITORY = 'https://github.com/acme/opsvorn';
const FALLBACK_SHA = '4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39';

const port = Number(process.env.PORT || 4009);
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`;
const checkoutPort = Number(process.env.CHECKOUT_PORT || 14009);
const pricingPort = Number(process.env.PRICING_PORT || 14109);
const verbose = ['1', 'true', 'yes'].includes((process.env.DEV_SDK_PYTHON_VERBOSE ?? '').trim().toLowerCase());
const withServices = !['0', 'false', 'no'].includes((process.env.DEV_SDK_PYTHON_SERVICES ?? '').trim().toLowerCase());
const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const sdkDir = pythonSdkDir();

for (const [name, value] of [['PORT', port], ['CHECKOUT_PORT', checkoutPort], ['PRICING_PORT', pricingPort]] as const) {
  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    console.error(`${name} must be a port number (got "${process.env[name]}").`);
    process.exit(1);
  }
}

// ------------------------------------------------------------------ Python and the repository

interface Python {
  cmd: string;
  version: string;
  flask: string | null;
}

const PROBE = `import sys
try:
    import flask
    from importlib.metadata import version
    f = version("flask")
except Exception:
    f = ""
print("%d.%d %s" % (sys.version_info[0], sys.version_info[1], f))`;

function findPython(): Python {
  const wanted = process.env.OPSVORN_PYTHON?.trim();
  const candidates = wanted ? [wanted] : process.platform === 'win32' ? ['py', 'python'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const probe = spawnSync(cmd, ['-c', PROBE], { encoding: 'utf8', timeout: 20_000 });
    if (probe.status !== 0) continue;
    const [version = '', flask = ''] = probe.stdout.trim().split(' ');
    const [major = 0, minor = 0] = version.split('.').map(Number);
    if (major < 3 || (major === 3 && minor < 9)) {
      console.error(`${cmd} is Python ${version}; the Opsvorn SDK needs Python 3.9 or newer (set OPSVORN_PYTHON).`);
      process.exit(1);
    }
    return { cmd, version, flask: flask || null };
  }
  console.error(wanted ? `Could not run OPSVORN_PYTHON (${wanted}).` : 'No python3 on PATH; install Python 3.9+ or set OPSVORN_PYTHON.');
  process.exit(1);
}

function git(...args: string[]): string | null {
  const res = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', timeout: 10_000 });
  return res.status === 0 ? res.stdout.trim() || null : null;
}

const python = findPython();
const repositoryUrl = process.env.OPSVORN_GIT_REPOSITORY_URL?.trim() || git('remote', 'get-url', 'origin') || FALLBACK_REPOSITORY;
const commitSha = process.env.OPSVORN_GIT_COMMIT_SHA?.trim() || git('rev-parse', 'HEAD') || FALLBACK_SHA;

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
  hostMetrics: false,
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app } = opsvorn;

let ingestKey = '';
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Admin', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  const cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const key = await app.inject({ method: 'POST', url: '/api/v1/ingest-keys', payload: { name: 'Python services (dev)' }, headers: { cookie } });
  if (key.statusCode >= 400) throw new Error(`ingest key: ${key.body}`);
  ingestKey = (key.json() as { token: string }).token;
} catch (err) {
  console.error(`Could not set up the dev workspace: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

// ------------------------------------------------------------------ the Python services

let stopping = false;
const children: ChildProcess[] = [];

interface Service {
  name: string;
  script: string;
  port: number;
  version: string;
  env?: Record<string, string>;
}

function serviceEnv(s: Service): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // The services take their configuration from this script; inherited OTel/Datadog settings would
  // change it, but other OPSVORN_* settings (OPSVORN_DEBUG, OPSVORN_SAMPLE_RATE, ...) pass through.
  for (const [k, v] of Object.entries(process.env)) if (!/^(OTEL_|DD_)/.test(k) && k !== 'OPSVORN_PYTHON') env[k] = v;
  return {
    ...env,
    PYTHONPATH: [sdkDir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
    PYTHONUNBUFFERED: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    OPSVORN_ENDPOINT: baseUrl,
    OPSVORN_INGEST_KEY: ingestKey,
    OPSVORN_SERVICE: s.name,
    OPSVORN_ENV: ENV,
    OPSVORN_VERSION: s.version,
    OPSVORN_GIT_REPOSITORY_URL: repositoryUrl,
    OPSVORN_GIT_COMMIT_SHA: commitSha,
    OPSVORN_FLUSH_INTERVAL: process.env.OPSVORN_FLUSH_INTERVAL || '2',
    HOST: '127.0.0.1',
    PORT: String(s.port),
    ...s.env,
  };
}

/** Starts one service and resolves once it prints its "listening on" line. */
function startService(s: Service): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn(python.cmd, ['-m', 'opsvorn_sdk', python.cmd, `examples/${s.script}`], {
      cwd: sdkDir,
      env: serviceEnv(s),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    const recent: string[] = [];
    let ready = false;
    const onLine = (line: string) => {
      recent.push(line);
      if (recent.length > 30) recent.shift();
      if (verbose) console.log(`  [${s.name}] ${line}`);
      if (!ready && /listening on http/.test(line)) {
        ready = true;
        resolve(child);
      }
    };
    createInterface({ input: child.stdout! }).on('line', onLine);
    createInterface({ input: child.stderr! }).on('line', onLine);
    child.on('error', (err) => reject(new Error(`${s.name} could not start: ${err.message}`)));
    child.on('exit', (code, signal) => {
      if (stopping) return;
      const why = `${s.name} exited (${signal ?? `code ${code}`})`;
      if (!ready) return reject(new Error(`${why}:\n${recent.map((l) => `    ${l}`).join('\n')}`));
      console.error(`\n  ${why}; its last output:\n${recent.map((l) => `    ${l}`).join('\n')}\n`);
      void shutdown(1);
    });
  });
}

const pricingUrl = `http://127.0.0.1:${pricingPort}`;
const checkoutUrl = `http://127.0.0.1:${checkoutPort}`;
let checkoutFramework = 'wsgi';
if (withServices) {
  try {
    await startService({ name: 'pricing', script: 'pricing.py', port: pricingPort, version: '1.8.2' });
    const checkout = { name: 'checkout', script: 'checkout.py', port: checkoutPort, version: '3.2.0', env: { PRICING_URL: pricingUrl } };
    checkoutFramework = python.flask && process.env.CHECKOUT_FRAMEWORK !== 'wsgi' ? 'flask' : 'wsgi';
    await startService({ ...checkout, env: { ...checkout.env, CHECKOUT_FRAMEWORK: checkoutFramework } });
  } catch (err) {
    console.error(`\n  ${errorMessage(err)}\n`);
    await shutdown(1);
  }
}

// ------------------------------------------------------------------ traffic

const CARTS = ['c-100', 'c-200', 'c-300'];
const pick = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)]!;
let tick = 0;
const stats = { requests: 0, errors: 0 };

function nextRequest(): { url: string; headers?: Record<string, string> } {
  tick++;
  // Zero units with the bulk coupon: ZeroDivisionError in pricing, a 502 from checkout.
  if (tick % 17 === 0) return { url: `${checkoutUrl}/checkout/c-empty?coupon=BULK2000` };
  if (tick % 23 === 0) return { url: `${checkoutUrl}/reports/inventory` };
  const r = Math.random();
  if (r < 0.08) return { url: `${pricingUrl}/price/ZZ-${10 + Math.floor(Math.random() * 90)}` }; // unknown SKU: 404
  if (r < 0.16) return { url: `${pricingUrl}/price/${pick(['KB-01', 'MS-02', 'MN-27'])}?qty=${1 + Math.floor(Math.random() * 3)}`, headers: { 'x-customer-id': pick(['c_5120', 'c_6033']) } };
  const coupon = Math.random() < 0.3 ? `?coupon=${pick(['SPRING10', 'WELCOME5', 'BULK2000'])}` : '';
  return { url: `${checkoutUrl}/checkout/${pick(CARTS)}${coupon}` };
}

async function sendTraffic() {
  const { url, headers } = nextRequest();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    await res.arrayBuffer();
    stats.requests++;
    if (res.status >= 500) stats.errors++;
  } catch {
    stats.errors++;
  }
}

let trafficTimer: NodeJS.Timeout | null = null;
let inFlight = 0;
if (withServices && !stopping) {
  trafficTimer = setInterval(() => {
    if (stopping || inFlight >= 8) return;
    inFlight++;
    void sendTraffic().finally(() => inFlight--);
  }, 450);
}

let wheelLines: string;
try {
  const wheel = await pythonWheel();
  wheelLines = `${baseUrl}/sdk/python/${wheel.filename}
              pip install --index-url ${baseUrl}/sdk/python/simple/ opsvorn-sdk`;
} catch (err) {
  wheelLines = `not available: ${errorMessage(err)}`;
}
const launcherPython = path.basename(python.cmd);
const servicesLines = withServices
  ? `  Services:   pricing   ${pricingUrl}  (wsgiref + sqlite3, pid ${children[0]?.pid})
              checkout  ${checkoutUrl}  (${checkoutFramework === 'flask' ? `Flask ${python.flask}` : 'plain WSGI'}, pid ${children[1]?.pid})
              Python ${python.version} (${python.cmd}), launched like: opsvorn-run ${launcherPython} examples/pricing.py
  Traffic:    a request every 450 ms; zero-unit bulk coupons raise ZeroDivisionError in pricing
  Frames:     ${repositoryUrl} at ${commitSha.slice(0, 12)}`
  : `  Services:   none (DEV_SDK_PYTHON_SERVICES=0); start your own app with:
              OPSVORN_ENDPOINT=${baseUrl} OPSVORN_INGEST_KEY=${ingestKey} opsvorn-run python app.py`;

console.log(`
  Opsvorn (Python SDK dev) is running at ${baseUrl}/apm

  Sign in:    ${EMAIL} / ${PASSWORD}
  Ingest key: ${ingestKey}
${servicesLines}
  Errors:     ${baseUrl}/apm/errors
  Traces:     ${baseUrl}/apm/traces
  Logs:       ${baseUrl}/logs${withServices ? '?q=service:pricing' : ''}
  Guide:      ${baseUrl}/data-sources?source=sdk-python
  Wheel:      ${wheelLines}

  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

const statsTimer = setInterval(() => {
  if (verbose) console.log(`  traffic: ${stats.requests} requests, ${stats.errors} errors`);
}, 30_000);
statsTimer.unref();

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(code || 1), 10_000);
  force.unref();
  if (trafficTimer) clearInterval(trafficTimer);
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const kill = setTimeout(() => child.kill('SIGKILL'), 3_000);
          child.once('exit', () => {
            clearTimeout(kill);
            resolve();
          });
          child.kill('SIGTERM');
        }),
    ),
  );
  await opsvorn.close().catch(() => undefined);
  process.exit(code);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('exit', () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
});
