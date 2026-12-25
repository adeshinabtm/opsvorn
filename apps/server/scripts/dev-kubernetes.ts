/**
 * `scripts/dev-kubernetes.ts` runs Opsvorn in memory for working on Kubernetes monitoring, with the
 * three simulated clusters of `dev-kubernetes-sim.ts`:
 *
 * - prod-use1 (EKS, OpenTelemetry chart): 6 nodes and ~75 pods of a shop, with a crash-looping
 *   deployment (config error), an OOM-killed worker, a pending job (Insufficient cpu), a stuck
 *   rollout (ImagePullBackOff), a cordoned node, an HPA at its maximum and a checkout deployment
 *   that rolls out every 20 minutes;
 * - staging-euw1 (GKE, OpenTelemetry chart): healthy;
 * - legacy-dd (Datadog Agent): metrics only, so its inventory comes from `kubernetes.*` series.
 *
 * Two hours of history are written at boot (objects, events, metrics, the last 30 minutes of
 * container logs and traces). After that everything goes through the real intake endpoints every
 * 15 seconds, gzipped, with an ingest key: `/k8s/otlp/v1/logs` (k8sobjects pulls every minute,
 * events), `/v1/metrics` (kubeletstats, k8s_cluster), `/v1/logs`, `/v1/traces` and
 * `/api/v2/series` (the Datadog Agent's kubelet and kubernetes_state_core checks).
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 *
 *   PORT           port for the UI/API (default 4010)
 *   HOST           interface to bind (default 127.0.0.1)
 *   DEV_K8S_EMPTY  set to 1 for a workspace without clusters (the setup state)
 *
 * Build the web app first (`pnpm build`), then:
 *   PORT=4010 pnpm --filter @opsvorn/server exec tsx scripts/dev-kubernetes.ts
 */
import { gzipSync } from 'node:zlib';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { parseSeriesV2Json } from '../src/telemetry/intake/datadog';
import { cumulativeTracker } from '../src/telemetry/intake/deliver';
import { convertLogs, convertMetrics, convertSpans } from '../src/telemetry/intake/otlp-convert';
import { decodeLogsJson, decodeMetricsJson, decodeTracesJson } from '../src/telemetry/intake/otlp-json';
import { ingestK8sLogs } from '../src/telemetry/kubernetes/ingest';
import { runK8sInventory } from '../src/telemetry/kubernetes/metrics-inventory';
import { runK8sRetention } from '../src/telemetry/kubernetes/runtime';
import { writeLogs } from '../src/telemetry/logs/store';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { writeSpans } from '../src/telemetry/traces/store';
import { createSim, type Json, MINUTE, SECOND, type WatchRecord } from './dev-kubernetes-sim';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
/** The live loop's grid: usage metrics, events, container logs and spans. */
const LIVE_MS = 15 * SECOND;
/** Cluster state metrics (k8s_cluster, kubernetes_state_core). */
const STATE_MS = 30 * SECOND;
/** k8sobjects pulls. */
const PULL_MS = MINUTE;
/** History cadences (coarser than live, to keep the boot short). */
const HISTORY_USAGE_MS = MINUTE;
const HISTORY_PULL_MS = 2 * MINUTE;
const HISTORY_SIGNALS_MS = 30 * MINUTE;

const empty = ['1', 'true', 'yes'].includes((process.env.DEV_K8S_EMPTY ?? '').trim().toLowerCase());
const port = Number(process.env.PORT || 4010);
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`;

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a port number (got "${process.env.PORT}").`);
  process.exit(1);
}

const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;

const sim = createSim(Date.now());
const S = sim.start;
const otelClusters = sim.clusters.filter((c) => c.objects).map((c) => c.name);
const ddClusters = sim.clusters.filter((c) => !c.objects).map((c) => c.name);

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
const { app, ctx } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

const warned = new Set<string>();
/** Logs a problem once per kind, so a systematic rejection does not flood the console. */
function warnOnce(kind: string, message: string) {
  if (warned.has(kind)) return;
  warned.add(kind);
  console.warn(`  ${kind}: ${message}`);
}

// ------------------------------------------------------------------ history (direct writes)

const tracker = cumulativeTracker(ctx);
const stats = { pulls: 0, events: 0, points: 0, logs: 0, spans: 0, changes: 0 };

async function storeSamples(kind: string, records: MetricSampleInput[]) {
  if (!records.length) return;
  const res = await ingestMetrics(ctx, records, { now: S, maxPastMs: sim.history + 10 * MINUTE });
  if (res.rejected) warnOnce(`${kind} history`, `${res.rejected} points rejected: ${(res.errors ?? []).slice(0, 3).join('; ')}`);
  stats.points += res.accepted;
}

async function storeOtelMetrics(name: string, t: number, kind: 'usage' | 'state') {
  const converted = convertMetrics(decodeMetricsJson(sim.otelMetrics(name, t, kind)), tracker, t);
  await storeSamples(`${name} ${kind} metrics`, converted.records);
}

async function storeDatadog(name: string, t: number, kind: 'kubelet' | 'ksm') {
  await storeSamples(`${name} ${kind} series`, parseSeriesV2Json(sim.datadogSeries(name, t, kind), t).records);
}

async function storeObjects(name: string, records: Parameters<typeof sim.objectsOtlp>[1], t: number) {
  if (!records.length) return;
  const json = sim.objectsOtlp(name, records, t);
  const res = await ingestK8sLogs(ctx, decodeLogsJson(json), { bytes: Buffer.byteLength(JSON.stringify(json)), now: t });
  if (res.rejected) warnOnce(`${name} objects history`, `${res.rejected} records rejected: ${res.errors.slice(0, 3).join('; ')}`);
  stats.events += res.events;
  stats.changes += res.changes;
}

async function storeSignals(name: string, from: number, to: number) {
  const logs = convertLogs(decodeLogsJson(sim.logs(name, from, to)), to);
  if (logs.records.length) {
    const res = await writeLogs(ctx, logs.records);
    if (res.rejected) warnOnce(`${name} logs history`, `${res.rejected} rejected: ${(res.errors ?? []).slice(0, 3).join('; ')}`);
    stats.logs += res.accepted;
  }
  const spans = convertSpans(decodeTracesJson(sim.traces(name, from, to)));
  if (spans.records.length) {
    const res = await writeSpans(ctx, spans.records);
    if (res.rejected) warnOnce(`${name} spans history`, `${res.rejected} rejected: ${(res.errors ?? []).slice(0, 3).join('; ')}`);
    stats.spans += res.accepted;
  }
}

/**
 * The last two hours, oldest first (the simulation hands out resourceVersions in the order it is
 * asked): usage every minute; objects, events, state metrics, retention and the metrics inventory
 * every two minutes; container logs and spans for the last 30 minutes.
 */
async function seedHistory() {
  const from = S - sim.history;
  let lastEvents = from;
  let pulls = 0;
  for (let t = from; t <= S; t += HISTORY_USAGE_MS) {
    for (const name of otelClusters) await storeOtelMetrics(name, t, 'usage');
    for (const name of ddClusters) await storeDatadog(name, t, 'kubelet');
    if ((t - from) % HISTORY_PULL_MS === 0) {
      for (const name of otelClusters) {
        await storeOtelMetrics(name, t, 'state');
        await storeObjects(name, sim.objects(name, t), t);
        await storeObjects(name, sim.events(name, lastEvents, t), t);
      }
      for (const name of ddClusters) await storeDatadog(name, t, 'ksm');
      lastEvents = t;
      await runK8sRetention(ctx, t, pulls++ % 10 === 0);
      await runK8sInventory(ctx, t);
      stats.pulls++;
    }
    if (t > S - HISTORY_SIGNALS_MS) for (const name of otelClusters) await storeSignals(name, t - HISTORY_USAGE_MS, t);
    if ((t - from) % (30 * MINUTE) === 0 && t > from) console.log(`  … ${Math.round((t - from) / MINUTE)} of ${Math.round(sim.history / MINUTE)} minutes (${elapsed()})`);
  }
}

// ------------------------------------------------------------------ live (real intake endpoints)

let ingestKey = '';

/** POSTs a gzipped JSON payload to an intake endpoint, like a collector or an Agent would. */
async function post(url: string, payload: Json, auth: 'otlp' | 'datadog' = 'otlp') {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
  if (auth === 'datadog') headers['dd-api-key'] = ingestKey;
  else headers.authorization = `Bearer ${ingestKey}`;
  const res = await app.inject({ method: 'POST', url, headers, payload: gzipSync(JSON.stringify(payload)) });
  if (res.statusCode >= 300) throw new Error(`POST ${url} -> ${res.statusCode} ${res.body.slice(0, 200)}`);
  const partial = res.body ? (res.json() as Json).partialSuccess : null;
  if (partial) warnOnce(`POST ${url}`, `partially rejected: ${partial.errorMessage ?? JSON.stringify(partial)}`);
}

const hasRecords = (json: Json, key: 'resourceLogs' | 'resourceSpans') => Array.isArray(json[key]) && json[key].length > 0;

async function liveRound(t: number, previous: number) {
  for (const name of otelClusters) {
    await post('/v1/metrics', sim.otelMetrics(name, t, 'usage'));
    if (t % STATE_MS === 0) await post('/v1/metrics', sim.otelMetrics(name, t, 'state'));
    if (t % PULL_MS === 0) await post('/k8s/otlp/v1/logs', sim.objectsOtlp(name, sim.objects(name, t), t));
    const events: WatchRecord[] = sim.events(name, previous, t);
    if (events.length) await post('/k8s/otlp/v1/logs', sim.objectsOtlp(name, events, t));
    const logs = sim.logs(name, previous, t);
    if (hasRecords(logs, 'resourceLogs')) await post('/v1/logs', logs);
    const traces = sim.traces(name, previous, t);
    if (hasRecords(traces, 'resourceSpans')) await post('/v1/traces', traces);
  }
  for (const name of ddClusters) {
    await post('/api/v2/series', sim.datadogSeries(name, t, 'kubelet'), 'datadog');
    if (t % STATE_MS === 0) await post('/api/v2/series', sim.datadogSeries(name, t, 'ksm'), 'datadog');
  }
}

let liveTimer: NodeJS.Timeout | null = null;
let liveRun: Promise<void> = Promise.resolve();
let liveFailures = 0;
/** The last round sent; the history ends at S, so the live data continues it without a gap. */
let lastTick = S;

async function liveTick() {
  const now = Math.floor(Date.now() / LIVE_MS) * LIVE_MS;
  try {
    // Rounds missed while seeding (or while the process was busy) are sent too, up to 10 minutes back.
    for (let t = Math.max(lastTick + LIVE_MS, now - 10 * MINUTE); t <= now; t += LIVE_MS) {
      await liveRound(t, Math.max(lastTick, t - 10 * MINUTE));
      lastTick = t;
    }
    liveFailures = 0;
  } catch (err) {
    if (liveFailures++ % 20 === 0) console.error(`  Live round failed: ${errorMessage(err)}`);
  }
}

// ------------------------------------------------------------------ boot

try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Admin', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  ingestKey = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Kubernetes clusters (dev)' })).token;
  if (!empty) {
    console.log(`  Writing ${Math.round(sim.history / MINUTE)} minutes of history for ${sim.clusters.length} simulated clusters…`);
    await seedHistory();
  }
} catch (err) {
  console.error(`Could not seed the dev workspace: ${errorMessage(err)}`);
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

if (!empty) {
  liveRun = liveTick();
  liveTimer = setInterval(() => {
    liveRun = liveRun.then(liveTick);
  }, LIVE_MS);
}

const describe = (name: string) => {
  const s = sim.summary(name, S);
  const info = sim.clusters.find((c) => c.name === name)!;
  const via = info.objects ? `${info.flavor.toUpperCase()}, OpenTelemetry chart` : 'Datadog Agent, metrics only';
  return `${name} (${via}): ${s.nodes} nodes, ${s.pods} pods, ${s.workloads} workloads`;
};
const nextRollout = Math.max(0, Math.round((sim.nextRollout(Date.now()) - Date.now()) / MINUTE));

console.log(`
  Opsvorn (Kubernetes dev) is running at ${baseUrl}/infrastructure/kubernetes

  Sign in:    ${EMAIL} / ${PASSWORD}
  Ingest key: ${ingestKey}
${
  empty
    ? '  Empty workspace (DEV_K8S_EMPTY): no clusters. Send your own with the ingest key above.'
    : `  Clusters:   ${sim.clusters.map((c) => describe(c.name)).join('\n              ')}
  History:    ${stats.pulls} pulls, ${stats.events} events, ${stats.changes} change events, ${stats.points.toLocaleString('en-US')} metric points,
              ${stats.logs.toLocaleString('en-US')} log lines and ${stats.spans.toLocaleString('en-US')} spans (written in ${elapsed()})
  Problems:   prod-use1: fraud-scorer crash-looping (config error) after its node was drained,
              order-worker OOM-killed, notifications failing its liveness probe,
              feature-flags rollout stuck on ImagePullBackOff,
              ml-feature-backfill pending (Insufficient cpu), storefront HPA at its maximum,
              node ip-10-0-66-17 cordoned, settlement-report CronJob failing, ledger-export PVC pending;
              legacy-dd: billing-worker crash-looping
  Live:       every ${LIVE_MS / SECOND}s through /k8s/otlp/v1/logs, /v1/metrics, /v1/logs, /v1/traces and /api/v2/series;
              the next checkout rollout in prod-use1 starts in ${nextRollout} min (then every 20 min)`
}

  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  if (liveTimer) clearInterval(liveTimer);
  await liveRun.catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
