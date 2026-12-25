/**
 * Continuous profiler development server: an in-memory Opsvorn with a few hours of profiles from
 * four services, each sent the way its profiler really sends them, plus the traces that link
 * profile samples to requests:
 *
 *   checkout      Go      Datadog profiler (POST /profiling/v1/input): cpu, delta-heap, delta-mutex, goroutines
 *   order-worker  Java    gzipped pprof (POST /v1/profiles): cpu-time, wall-time, alloc, lock
 *   search        Python  Pyroscope (POST /ingest): cpu as multipart pprof; wall, alloc_space, exceptions folded
 *   frontend      Node    pprof (POST /v1/profiles): wall + cpu time, heap
 *
 * Each service deploys a new version during the window. checkout v1.43.0 compiles a regexp per
 * rule match and round-trips carts through canonical JSON (CPU and allocations up, GC with them);
 * order-worker 3.15.0 adds a synchronous audit trail (CPU, allocations and lock contention);
 * frontend 5.3.0 renders a recommendations rail (CPU and heap). search 2.7.0 is an improvement
 * (cached regexps and orjson) except that /suggest now tokenizes. Version compare, the timeline
 * and the diff flame graph have something to find, and samples carry span ids so the APM trace
 * view's "Code hotspots" tab works on the generated traces.
 *
 * Every signal is real (no query override): history is decoded the way the intake decodes it and
 * written to the profile store, live minutes are uploaded to the HTTP intake. Opsvorn profiles
 * itself too (service "opsvorn"). The simulated fleet lives in profiling-sim.ts (the demo uses it too).
 *
 *   PORT=4003 pnpm --filter @opsvorn/server exec tsx scripts/dev-profiling.ts
 *
 *   PORT             port for the UI/API (default 4003)
 *   PROFILING_HOURS  hours of history (default 4, 1-24)
 *   PROFILING_SEED   random seed (default 42)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { createProfilingSim, type SimPost } from './profiling-sim';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const port = Number(process.env.PORT?.trim() || 4003);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const HOST = '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const HOURS = Math.min(24, Math.max(1, Math.round(Number(process.env.PROFILING_HOURS) || 4)));
const SEED = Number(process.env.PROFILING_SEED) || 42;

const sim = createProfilingSim({ hours: HOURS, seed: SEED });

// The dev server profiles itself too: service "opsvorn" in the profiler.
process.env.OPSVORN_SELF_PROFILE ??= '1';

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host: HOST,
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
  await app.listen({ port, host: HOST });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

const localUrl = `http://${HOST}:${port}`;
let cookie = '';
let ingestToken = '';

async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 300)}`);
  if (url === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

/** Uploads through the HTTP intake, the way the profiler would. */
const post: SimPost = async (r) => {
  const res = await fetch(`${localUrl}${r.path}`, { method: 'POST', headers: r.headers, body: new Uint8Array(r.body) });
  return { status: res.status, body: await res.text() };
};

try {
  await api('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  ingestToken = (await api<{ token: string }>('POST', '/api/v1/ingest-keys', { name: 'Profiler dev traffic' })).token;
  console.log(`\n  Building ${HOURS} hours of profiles and traces …`);
  await sim.seedHistory(ctx, (pct, ms) => console.log(`  ${pct}% (${Math.round(ms / 1000)} s)`));
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();
sim.startLive({ ctx, token: ingestToken, post });

const { stats } = sim;
const exampleLines = [...sim.examples()].map(([name, e]) => `  ${name.padEnd(13)} ${baseUrl}/apm/traces/${e.traceId}?span=${e.spanId}`);
const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (Continuous Profiler dev) is running at ${baseUrl}/profiling

  Sign in:     ${EMAIL} / ${PASSWORD}
  Ingest key:  ${ingestToken}
  History:     ${HOURS} h, ${stats.uploads.toLocaleString('en-US')} uploads (${stats.profiles.toLocaleString('en-US')} profiles), ${stats.traces.toLocaleString('en-US')} traces, built in ${(stats.ms / 1000).toFixed(1)} s
  Live:        every host uploads each minute through the intake; Opsvorn profiles itself (service "opsvorn")

${sim.describe().join('\n')}

  Code hotspots (the entry span with the most profile samples, last 30 minutes):
${exampleLines.join('\n')}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  sim.stop();
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
