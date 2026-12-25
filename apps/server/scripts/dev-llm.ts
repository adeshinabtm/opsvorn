/**
 * Dev server for LLM Observability: Opsvorn in memory with a few hours of realistic LLM traffic sent
 * through the real OTLP/HTTP intake, in all three attribute conventions (OpenTelemetry GenAI,
 * OpenLLMetry and OpenInference), plus custom evaluations, llm.* metrics and a light live stream.
 * The traffic itself comes from `llm-traffic.ts` (the demo sends it too):
 *
 *   support-assistant  RAG agent: embeddings → retrieval → rerank → planner with a tool call → answer
 *                      (gpt-4o or claude-sonnet-4-5), multi-turn sessions; its answer template v4
 *                      (about 2 hours ago) makes answers longer, so cost per request jumps
 *   ticket-triage      OpenLLMetry workflow: JSON classification (gpt-4o-mini or an unpriced
 *                      fine-tune) and a draft reply (claude-haiku-4-5); PII and leaked keys in tickets
 *   docs-indexer       embeddings batch job with a burst of 429 rate-limit errors
 *   sales-copilot      OpenInference agent with a CRM tool, a guardrail, prompt caching and reported cost
 *
 *   PORT       port for the UI/API (default 4002)
 *   LLM_HOURS  hours of history (default 6, at most 23)
 *   LLM_LIVE   0 disables the live traffic
 *   LLM_SEED   seed of the traffic generator (default 7)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { createLlmTraffic, type LlmTraffic } from './llm-traffic';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const HOUR = 3_600_000;

const port = Number(process.env.PORT?.trim() || 4002);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const hoursSetting = Number(process.env.LLM_HOURS?.trim() || 6);
const HISTORY = Math.min(23, Math.max(0.5, Number.isFinite(hoursSetting) ? hoursSetting : 6)) * HOUR;
const LIVE = process.env.LLM_LIVE?.trim() !== '0';
const SEED = Number(process.env.LLM_SEED?.trim() || 7);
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

let cookie = '';
let ingestToken = '';

async function api<T>(method: string, url: string, body?: unknown, auth: 'session' | 'key' = 'session'): Promise<T> {
  const headers: Record<string, string> = auth === 'key' ? { authorization: `Bearer ${ingestToken}` } : { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 300)}`);
  if (url === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

let traffic: LlmTraffic | undefined;

async function seed(): Promise<void> {
  await api('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  ingestToken = (await api<{ token: string }>('POST', '/api/v1/ingest-keys', { name: 'LLM dev traffic' })).token;
  traffic = createLlmTraffic({
    ctx,
    ingest: (url, body) => api('POST', url, body, 'key'),
    historyMs: HISTORY,
    seed: SEED,
    log: (m) => console.log(m),
    progress: (m) => console.log(m),
  });
  console.log(`  ${await traffic.backfill()}`);
}

console.log(`\n  Seeding ${HISTORY / HOUR} hours of LLM traffic through ${baseUrl}/v1/traces …`);
try {
  await seed();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (LLM Observability dev) is running at ${baseUrl}/llm

  Sign in:     ${EMAIL} / ${PASSWORD}
  Ingest key:  ${ingestToken}
  OTLP:        POST ${baseUrl}/v1/traces  (Authorization: Bearer <ingest key>)
  Live:        ${LIVE ? 'a new interaction every ~10 s (LLM_LIVE=0 disables it)' : 'off'}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
if (LIVE) traffic?.startLive();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  traffic?.stop();
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
