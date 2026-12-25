// Throughput of the Google Cloud and Azure push endpoints, quoted in docs/ingest/gcp.md and
// docs/ingest/azure.md: records per second through POST /gcp/logs and POST /azure/logs into the
// real stores (PGlite), and the cost of the parsers and converters alone. The floors are loose so
// a loaded machine doesn't fail them; the measurements are logged.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { splitAzureBody } from '../src/telemetry/azure/body';
import { convertAzureRecords } from '../src/telemetry/azure/records';
import { gcpLogsBatch, parsePush } from '../src/telemetry/gcp/pubsub';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const fixture = (area: string) => JSON.parse(readFileSync(new URL(`./fixtures/${area}/${area === 'gcp' ? 'log-entries' : 'records'}.json`, import.meta.url), 'utf8')) as Record<string, Json>;
const GCP = fixture('gcp');
const AZURE = fixture('azure');
// Typical traffic: request and application logs with some platform logs (audit logs, which also
// become change events, are measured by the functional tests).
const GCP_MIX = ['cloud_run_request', 'cloud_run_structured', 'gke_container', 'gke_container', 'gce_syslog', 'load_balancer', 'cloud_function', 'cloudsql'];
const AZURE_MIX = ['app_service_http', 'app_service_console', 'app_service_app', 'container_log_v2', 'function_app', 'front_door_access', 'key_vault', 'sql_errors', 'app_requests', 'app_dependencies_http', 'app_traces'];

const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

function gcpEntry(i: number): Json {
  const entry = structuredClone(GCP[GCP_MIX[i % GCP_MIX.length]!]!);
  const t = iso(now - 60_000 + (i % 50_000));
  return { ...entry, insertId: `tp-${i}`, timestamp: t, receiveTimestamp: t };
}

/** A push request as Pub/Sub sends it: one message, wrapped. */
const gcpPush = (i: number) =>
  JSON.stringify({
    message: {
      data: Buffer.from(JSON.stringify(gcpEntry(i))).toString('base64'),
      attributes: { 'logging.googleapis.com/timestamp': iso(now) },
      messageId: String(9_000_000 + i),
      publishTime: iso(now),
    },
    subscription: 'projects/shop-prod/subscriptions/opsvorn-logs',
  });

function azureRecord(i: number): Json {
  const record = structuredClone(AZURE[AZURE_MIX[i % AZURE_MIX.length]!]!);
  const t = iso(now - 60_000 + (i % 50_000));
  if ('TimeGenerated' in record) record.TimeGenerated = t;
  else record.time = t;
  if ('Id' in record) record.Id = (0x1000_0000_0000_0000n + BigInt(i)).toString(16);
  return record;
}

/** A forwarder request: Event Hub events (one `{"records": [...]}` envelope each) joined by newlines. */
function azureBody(first: number, envelopes: number, perEnvelope: number): string {
  const lines: string[] = [];
  for (let e = 0; e < envelopes; e++) {
    const records: Json[] = [];
    for (let r = 0; r < perEnvelope; r++) records.push(azureRecord(first + e * perEnvelope + r));
    lines.push(JSON.stringify({ records }));
  }
  return lines.join('\n');
}

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

const perSecond = (n: number, ms: number) => Math.round((n * 1000) / ms);

describe('push throughput', () => {
  it('POST /gcp/logs: one LogEntry per request, as Pub/Sub pushes them', { timeout: 120_000 }, async () => {
    const send = async (i: number) => {
      const res = await h.send('POST', `/gcp/logs?api_key=${h.key}`, gcpPush(i), { key: null, headers: { 'content-type': 'application/json' } });
      expect(res.statusCode).toBe(204);
      expect(res.headers['x-opsvorn-records-accepted']).toBe('1');
    };
    for (let i = 0; i < 20; i++) await send(i);

    const SEQUENTIAL = 300;
    let started = performance.now();
    for (let i = 0; i < SEQUENTIAL; i++) await send(1000 + i);
    const sequentialMs = performance.now() - started;

    // Pub/Sub pushes many messages at once to a fast endpoint.
    const CONCURRENT = 400;
    const PARALLEL = 8;
    let next = 0;
    started = performance.now();
    await Promise.all(
      Array.from({ length: PARALLEL }, async () => {
        while (next < CONCURRENT) await send(10_000 + next++);
      }),
    );
    const concurrentMs = performance.now() - started;

    // Relays may push arrays of wrapped messages: this is the store-bound rate.
    const BULK = 500;
    const BULK_REQUESTS = 5;
    started = performance.now();
    for (let r = 0; r < BULK_REQUESTS; r++) {
      const body = `[${Array.from({ length: BULK }, (_, i) => gcpPush(50_000 + r * BULK + i)).join(',')}]`;
      const res = await h.send('POST', '/gcp/logs', body, { headers: { 'content-type': 'application/json' } });
      expect(res.statusCode).toBe(204);
      expect(res.headers['x-opsvorn-records-accepted']).toBe(String(BULK));
    }
    const bulkMs = performance.now() - started;

    const PARSE = 5000;
    const bodies = Array.from({ length: PARSE }, (_, i) => gcpPush(100_000 + i));
    started = performance.now();
    let records = 0;
    for (const text of bodies) records += gcpLogsBatch(parsePush(text, JSON.parse(text), {}), now).logs.records.length;
    const parseMs = performance.now() - started;
    expect(records).toBe(PARSE);

    console.log(
      `[gcp-azure-throughput] /gcp/logs: ${perSecond(SEQUENTIAL, sequentialMs)} requests (= LogEntries)/s one at a time (${(sequentialMs / SEQUENTIAL).toFixed(2)} ms each), ` +
        `${perSecond(CONCURRENT, concurrentMs)}/s with ${PARALLEL} concurrent pushes, ${perSecond(BULK * BULK_REQUESTS, bulkMs)}/s in arrays of ${BULK}; ` +
        `parse + convert ${((parseMs * 1000) / PARSE).toFixed(1)} µs per message`,
    );
    expect(perSecond(SEQUENTIAL, sequentialMs)).toBeGreaterThan(20);
    expect((parseMs * 1000) / PARSE).toBeLessThan(2000);
  });

  it('POST /azure/logs: forwarder batches of diagnostic-settings envelopes', { timeout: 120_000 }, async () => {
    const ENVELOPES = 20;
    const PER_ENVELOPE = 50;
    const PER_REQUEST = ENVELOPES * PER_ENVELOPE;
    const send = async (first: number) => {
      const res = await h.send('POST', '/azure/logs', azureBody(first, ENVELOPES, PER_ENVELOPE), { headers: { 'content-type': 'application/json' } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ received: PER_REQUEST, accepted: PER_REQUEST, rejected: 0 });
      return res.json() as Json;
    };
    const warm = await send(0);
    // Application Insights requests and dependencies become spans.
    expect(warm.spans).toBeGreaterThan(0);

    const REQUESTS = 6;
    let started = performance.now();
    for (let i = 1; i <= REQUESTS; i++) await send(i * PER_REQUEST);
    const ms = performance.now() - started;

    const PARSE = 20_000;
    const text = azureBody(1_000_000, PARSE / 100, 100);
    started = performance.now();
    const split = splitAzureBody(text);
    const batch = convertAzureRecords(split.values, now);
    const parseMs = performance.now() - started;
    expect(batch.logs.records.length + batch.spans.records.length).toBe(PARSE);

    console.log(
      `[gcp-azure-throughput] /azure/logs: ${perSecond(REQUESTS * PER_REQUEST, ms)} records/s in requests of ${PER_REQUEST} records (${(ms / REQUESTS).toFixed(0)} ms each, ` +
        `${(text.length / PARSE).toFixed(0)} bytes per record); split + convert ${((parseMs * 1000) / PARSE).toFixed(1)} µs per record`,
    );
    expect(perSecond(REQUESTS * PER_REQUEST, ms)).toBeGreaterThan(200);
    expect((parseMs * 1000) / PARSE).toBeLessThan(1000);
  });
});
