// Azure push endpoints end to end: POST /azure/logs (diagnostic-settings records from the Event
// Hubs forwarder), POST /azure/eventgrid (both validation handshakes, Event Grid and CloudEvents
// schemas), the azure-monitor alert webhook and the statistics of GET /api/v1/azure/overview.
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AzureOverview } from '../src/shared/azure';
import { PUSH_KEY_MESSAGE } from '../src/telemetry/gcp/push-auth';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

type Obj = Record<string, unknown>;
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/azure/${name}`, import.meta.url), 'utf8')) as Record<string, Obj>;
const R = fixture('records.json');
const G = fixture('eventgrid.json');
const A = fixture('alerts.json');
const DAY = 86_400_000;
const FIXTURE_TIME = Date.parse('2026-12-11T10:00:00Z');
/** An Entra ID access token as Event Grid sends it when the subscription uses Entra authentication. */
const ENTRA_JWT = `eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from('{"aud":"api://opsvorn","iss":"https://sts.windows.net/t/"}').toString('base64url')}.c2ln`;

let h: Harness;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  await h?.close();
});

beforeEach(() => stores.reset());

const post = (path: string, body: unknown, headers: Record<string, string> = {}, key: string | null = h.key) =>
  h.send('POST', key ? `${path}?api_key=${key}` : path, typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body), {
    key: null,
    headers: { 'content-type': 'application/json', ...headers },
  });

const envelope = (...names: string[]) => ({ records: names.map((n) => R[n]) });

const changeEvents = async () =>
  (await h.api<{ events: Json[] }>('GET', `/events?from=${FIXTURE_TIME - 2 * DAY}&to=${Math.max(Date.now(), FIXTURE_TIME) + DAY}&limit=1000`)).events.filter((e) => e.source === 'azure');

describe('POST /azure/logs', () => {
  it('stores resource logs, App Insights spans and Activity Log changes', async () => {
    const res = await post('/azure/logs', envelope('app_service_http', 'app_requests', 'app_dependencies_sql', 'activity_write'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: 4, accepted: 4, rejected: 0, errors: [], logs: 2, spans: 2, changes: 1 });
    expect(stores.logs.map((l) => [l.source, l.service])).toEqual([
      ['azure.web', 'shop-api'],
      ['azure.activity_log', 'shop-api'],
    ]);
    expect(stores.spans.map((s) => [s.name, s.parentSpanId])).toEqual([
      ['GET /api/orders/{id}', null],
      ['SQL: sql-prod.database.windows.net | orders', '00f067aa0ba902b7'],
    ]);
    const change = (await changeEvents()).find((e) => e.title === 'Microsoft.Web/sites/config/write on shop-api');
    expect(change).toMatchObject({ kind: 'config', service: 'shop-api', author: 'ada@contoso.com' });
  });

  it('accepts concatenated envelopes and gzip, as the forwarder sends an Event Hubs batch', async () => {
    const body = [envelope('app_service_console', 'kube_audit'), envelope('nsg_flow'), envelope('key_vault')].map((e) => JSON.stringify(e)).join('\n');
    const res = await post('/azure/logs', gzipSync(body), { 'content-encoding': 'gzip' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ received: 6, accepted: 6, rejected: 0, logs: 6 });
    expect(stores.logs.map((l) => l.source)).toEqual(['azure.web', 'azure.containerservice', 'azure.network', 'azure.network', 'azure.network', 'azure.keyvault']);
  });

  it('requires a valid ingest key (401)', async () => {
    const missing = await post('/azure/logs', envelope('app_service_console'), {}, null);
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error).toBe(PUSH_KEY_MESSAGE);
    expect((await post('/azure/logs', envelope('app_service_console'), {}, 'not-a-key')).statusCode).toBe(401);
    const header = await post('/azure/logs', envelope('app_service_console'), { 'x-opsvorn-key': h.key }, null);
    expect(header.statusCode).toBe(200);
    expect(stores.logs).toHaveLength(1);
  });

  it('rejects bodies that are not JSON and keeps the good part of partly broken ones', async () => {
    const bad = await post('/azure/logs', 'this is not json');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('Invalid JSON body: invalid JSON at byte 0');

    const partly = await post('/azure/logs', `${JSON.stringify(envelope('app_service_console'))}\n{"records": [{"time": "2026-12`);
    expect(partly.statusCode).toBe(200);
    expect(partly.json()).toMatchObject({ received: 2, accepted: 1, rejected: 1 });
    expect(partly.json().errors[0]).toMatch(/^invalid JSON at byte \d+/);
  });

  it('asks the forwarder to retry while storage is down (503 + Retry-After)', async () => {
    stores.mode = 'throw';
    const res = await post('/azure/logs', envelope('app_service_console'));
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.json().error).toMatch(/temporarily unavailable/);
  });

  it('reports records the store rejects', async () => {
    stores.mode = { reject: 1, error: 'timestamp too old' };
    const res = await post('/azure/logs', envelope('app_service_console', 'app_service_app'));
    expect(res.json()).toMatchObject({ received: 2, accepted: 1, rejected: 1, errors: ['timestamp too old'] });
  });
});

describe('POST /azure/eventgrid', () => {
  it('answers the Event Grid subscription validation handshake', async () => {
    const res = await post('/azure/eventgrid', [G.validation], { 'aeg-event-type': 'SubscriptionValidation' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ validationResponse: '512d38b6-c7b8-40c8-89fe-f46f9e9622b6' });
    expect(stores.logs).toHaveLength(0);
  });

  it('answers the CloudEvents abuse-protection handshake', async () => {
    const res = await h.send('OPTIONS', `/azure/eventgrid?api_key=${h.key}`, undefined, { key: null, headers: { 'webhook-request-origin': 'eventgrid.azure.net' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['webhook-allowed-origin']).toBe('eventgrid.azure.net');
    expect(res.headers['webhook-allowed-rate']).toBe('*');
    expect(res.headers.allow).toBe('OPTIONS, POST');
    const plain = await h.send('OPTIONS', `/azure/eventgrid?api_key=${h.key}`, undefined, { key: null });
    expect(plain.statusCode).toBe(204);
    expect(plain.headers['webhook-allowed-origin']).toBeUndefined();
    expect((await h.send('OPTIONS', '/azure/eventgrid', undefined, { key: null, headers: { 'webhook-request-origin': 'eventgrid.azure.net' } })).statusCode).toBe(401);
  });

  it('stores Event Grid schema events; an Entra ID token in Authorization is fine', async () => {
    const res = await post('/azure/eventgrid', [G.write_success, G.image_pushed, G.blob_created], { authorization: `Bearer ${ENTRA_JWT}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: 3, accepted: 3, rejected: 0, errors: [], changes: 2 });
    expect(stores.logs.map((l) => l.source)).toEqual(['azure.eventgrid', 'azure.eventgrid', 'azure.eventgrid']);
    const titles = (await changeEvents()).map((e) => e.title);
    expect(titles).toContain('Image pushed: shop/checkout:1.4.2');
  });

  it('accepts CloudEvents batches and binary-mode CloudEvents', async () => {
    const batch = await post('/azure/eventgrid', [G.cloudevent_write], { 'content-type': 'application/cloudevents-batch+json; charset=utf-8' });
    expect(batch.statusCode).toBe(200);
    expect(batch.json()).toMatchObject({ accepted: 1, changes: 1 });

    const single = await post('/azure/eventgrid', { ...(G.cloudevent_write as Obj), id: 'ce-single' }, { 'content-type': 'application/cloudevents+json' });
    expect(single.json()).toMatchObject({ accepted: 1, changes: 1 });

    const binary = await post('/azure/eventgrid', JSON.stringify(G.blob_created.data), {
      'ce-specversion': '1.0',
      'ce-id': 'bin-1',
      'ce-type': 'Microsoft.Storage.BlobCreated',
      'ce-source': '/subscriptions/x/resourceGroups/rg-prod/providers/Microsoft.Storage/storageAccounts/stshop',
      'ce-subject': '/blobServices/default/containers/exports/blobs/b.csv',
      'ce-time': '2026-12-11T10:00:20Z',
    });
    expect(binary.statusCode).toBe(200);
    expect(binary.json()).toMatchObject({ accepted: 1, changes: 0 });
    expect(stores.logs.at(-1)).toMatchObject({ timestamp: Date.parse('2026-12-11T10:00:20Z'), message: 'Microsoft.Storage.BlobCreated /blobServices/default/containers/exports/blobs/b.csv' });
  });

  it('stores an operation seen in both the Activity Log and Event Grid once', async () => {
    const op = { ...(R.activity_write as Obj), correlationId: 'dual-corr-1' };
    const event = { ...(G.write_success as Obj), id: 'dual-1', data: { ...(G.write_success!.data as Obj), correlationId: 'dual-corr-1' } };
    const stored = async () => (await changeEvents()).filter((e) => e.title === 'Microsoft.Web/sites/config/write on shop-api').length;
    const before = await stored();
    const overviewBefore = await h.api<AzureOverview>('GET', '/azure/overview');
    expect((await post('/azure/logs', { records: [op] })).json()).toMatchObject({ changes: 1 });
    expect((await post('/azure/eventgrid', [event])).json()).toMatchObject({ changes: 1 });
    expect((await post('/azure/logs', { records: [op] })).statusCode).toBe(200);
    expect(await stored()).toBe(before + 1);
    // The Cloud page counts and lists it once too.
    const overview = await h.api<AzureOverview>('GET', '/azure/overview');
    expect(overview.push.changes - overviewBefore.push.changes).toBe(1);
    // A different operation on the same resource is another change.
    await post('/azure/eventgrid', [{ ...event, id: 'dual-2', data: { ...event.data, correlationId: 'dual-corr-2' } }]);
    expect(await stored()).toBe(before + 2);
  });

  it('rejects deliveries without events with 400, so Event Grid does not retry them', async () => {
    const empty = await post('/azure/eventgrid', [{ hello: 'world' }]);
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toMatch(/without id or eventType/);
    const text = await post('/azure/eventgrid', 'not json');
    expect(text.statusCode).toBe(400);
    expect(text.json().error).toBe('Invalid JSON body');
    expect((await post('/azure/eventgrid', [G.write_success], {}, null)).statusCode).toBe(401);
  });
});

describe('GET /api/v1/azure/overview', () => {
  it('counts requests, records per category, Event Grid types, spans and change events', async () => {
    const before = await h.api<AzureOverview>('GET', '/azure/overview');
    await post('/azure/logs', `${JSON.stringify(envelope('app_service_http', 'nsg_flow', 'app_requests'))}\n{broken`);
    await post('/azure/eventgrid', [G.slot_swap_completed]);
    const after = await h.api<AzureOverview>('GET', '/azure/overview');
    const endpoint = (o: AzureOverview, path: string) => o.push.endpoints.find((e) => e.path === path) ?? { requests: 0, records: 0, rejected: 0, lastError: null };
    expect(endpoint(after, '/azure/logs').requests - endpoint(before, '/azure/logs').requests).toBe(1);
    expect(endpoint(after, '/azure/logs').records - endpoint(before, '/azure/logs').records).toBe(6);
    expect(endpoint(after, '/azure/logs').rejected - endpoint(before, '/azure/logs').rejected).toBe(1);
    expect(endpoint(after, '/azure/logs').lastError).toMatch(/^invalid JSON at byte/);
    expect(endpoint(after, '/azure/eventgrid').requests - endpoint(before, '/azure/eventgrid').requests).toBe(1);
    const count = (o: AzureOverview, key: string) => o.push.logs.find((l) => l.key === key)?.count ?? 0;
    expect(count(after, 'networksecuritygroupflowevent') - count(before, 'networksecuritygroupflowevent')).toBe(3);
    expect(count(after, 'eventgrid:Microsoft.Web.SlotSwapCompleted') - count(before, 'eventgrid:Microsoft.Web.SlotSwapCompleted')).toBe(1);
    expect(after.push.logs.find((l) => l.key === 'eventgrid:Microsoft.Web.SlotSwapCompleted')?.label).toBe('Event Grid: Microsoft.Web.SlotSwapCompleted');
    expect(after.push.logs.find((l) => l.key === 'appservicehttplogs')?.label).toBe('App Service HTTP logs');
    expect(after.push.spans - before.push.spans).toBe(1);
    // Logs only: the span and the broken line are not log records.
    expect(after.push.logRecords - before.push.logRecords).toBe(5);
    expect(after.push.recentChanges.map((c) => c.title)).toContain('Slot swap on shop-api: staging → production');
    expect(after.accounts).toEqual([]);
  });

  it('is only for signed-in users', async () => {
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/azure/overview' })).statusCode).toBe(401);
  });
});

describe('Azure Monitor webhook (POST /api/v1/integrations/:token/azure-monitor)', () => {
  let url = '';

  beforeAll(async () => {
    const svc = await h.api<{ id: string }>('POST', '/services', { name: 'Shop' });
    const key = await h.api<{ token: string; url: string }>('POST', `/services/${svc.id}/integration-keys`, { name: 'Azure Monitor', type: 'azure-monitor' });
    expect(key.url).toBe(`http://opsvorn.test/api/v1/integrations/${key.token}/azure-monitor`);
    url = key.url.replace('http://opsvorn.test', '');
  });

  const alert = (body: unknown, headers: Record<string, string> = {}) =>
    h.opsvorn.app.inject({ method: 'POST', url, payload: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

  it('opens an alert when an Azure Monitor alert fires and resolves it when it resolves', async () => {
    const fired = await alert(A.metric);
    expect(fired.statusCode).toBe(200);
    expect(fired.json()).toMatchObject({ ok: true, schema: 'common', processed: 1, results: [{ created: true }] });
    const id = fired.json().results[0].alertId as string;
    expect(await h.api('GET', `/alerts/${id}`)).toMatchObject({ status: 'triggered', severity: 'info', source: 'azure-monitor', summary: 'WCUS-R2-Gen2 on wcus-r2-gen2' });

    expect((await alert(A.metric)).json().results[0]).toMatchObject({ alertId: id, created: false });

    const resolved = await alert(A.resolved);
    expect(resolved.json().results[0]).toMatchObject({ alertId: id, matched: 1 });
    expect((await h.api('GET', `/alerts/${id}`)).status).toBe('resolved');

    const overview = await h.api<AzureOverview>('GET', '/azure/overview');
    expect(overview.push.recentAlerts[0]).toMatchObject({ action: 'resolve', service: 'Shop' });
  });

  it('maps severities and accepts the older schemas, whatever the content type', async () => {
    const critical = await alert(A.metricSev0);
    expect(await h.api('GET', `/alerts/${critical.json().results[0].alertId}`)).toMatchObject({ severity: 'critical', summary: 'disk-full on vm-db-1' });

    const health = await alert(A.serviceHealth);
    expect(await h.api('GET', `/alerts/${health.json().results[0].alertId}`)).toMatchObject({ severity: 'high', summary: 'Azure incident: Storage degraded' });

    const legacy = await alert(JSON.stringify(A.legacyMetric), { 'content-type': 'text/plain' });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).toMatchObject({ schema: 'metric', processed: 1 });

    const budget = await alert(A.budget);
    expect(budget.json()).toMatchObject({ schema: 'budget' });
    expect(await h.api('GET', `/alerts/${budget.json().results[0].alertId}`)).toMatchObject({ severity: 'warning' });
  });

  it('rejects unknown tokens and payloads that are not Azure Monitor alerts', async () => {
    const unknown = await h.opsvorn.app.inject({ method: 'POST', url: '/api/v1/integrations/not-a-real-token/azure-monitor', payload: A.metric });
    expect(unknown.statusCode).toBe(404);
    const text = await alert('not json at all', { 'content-type': 'text/plain' });
    expect(text.statusCode).toBe(400);
    expect(text.json().error).toBe('The request body is not JSON');
    const other = await alert({ hello: 'world' });
    expect(other.statusCode).toBe(400);
    expect(other.json().error).toMatch(/Not an Azure Monitor alert payload/);
  });
});
