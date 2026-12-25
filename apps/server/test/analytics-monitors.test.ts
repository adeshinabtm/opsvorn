// Product metric monitors (notify channels, page a service, recover), and who may do what.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, channels, services } from '../src/db/schema';
import { runDueMonitors, runMonitor } from '../src/telemetry/analytics/monitors';
import type { AnalyticsMonitor, AnalyticsSource, MonitorEvaluation, MonitorState } from '../src/telemetry/analytics/types';
import { bootAnalytics, DAY, HOUR, MIN, track, type AnalyticsHarness, type Json } from './analytics-helpers';

let h: AnalyticsHarness;
let hookServer: http.Server;
let hookUrl: string;
const hooks: Json[] = [];
let serviceId: string;
let channelId: string;
const NOW = Date.now();
const STEPS = [{ event: 'checkout_started' }, { event: 'order_completed' }];

beforeAll(async () => {
  hookServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hooks.push(JSON.parse(body));
      res.writeHead(200).end('ok');
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
  hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`;
  h = await bootAnalytics();
  const [svc] = await h.opsvorn.ctx.db.insert(services).values({ name: 'Checkout' }).returning();
  const [ch] = await h.opsvorn.ctx.db.insert(channels).values({ name: 'Ops webhook', type: 'webhook', config: { url: hookUrl } }).returning();
  serviceId = svc!.id;
  channelId = ch!.id;

  // Ten people started checkout in the last hour; two finished.
  const msgs: Json[] = [];
  for (let i = 0; i < 10; i++) {
    const t = NOW - 40 * MIN + i * 10_000;
    msgs.push(track(`c${i}`, 'checkout_started', t));
    if (i < 2) msgs.push(track(`c${i}`, 'order_completed', t + MIN));
  }
  // Searches: ten in the same hour yesterday, two now.
  for (let i = 0; i < 10; i++) msgs.push(track(`s${i}`, 'search', NOW - DAY - 30 * MIN + i * 1000));
  for (let i = 0; i < 2; i++) msgs.push(track(`s${i}`, 'search', NOW - 30 * MIN + i * 1000));
  await h.load(msgs);
});

afterAll(async () => {
  await h?.close();
  hookServer?.closeAllConnections();
  await new Promise((resolve) => hookServer?.close(resolve));
});

const evaluate = (id: string) => h.api<{ monitor: AnalyticsMonitor; evaluation: MonitorEvaluation }>('POST', `/analytics/monitors/${id}/evaluate`);
const serviceAlerts = async () => (await h.opsvorn.ctx.db.select().from(alerts)).filter((a) => a.serviceId === serviceId);

describe('monitors', () => {
  let paging: AnalyticsMonitor;

  it('pages the service and notifies channels when conversion drops below the threshold', async () => {
    paging = await h.api<AnalyticsMonitor>('POST', '/analytics/monitors', {
      name: 'Checkout conversion',
      query: { kind: 'funnel', steps: STEPS },
      condition: { type: 'threshold', op: 'below', value: 30 },
      windowMinutes: 60,
      minSample: 5,
      action: 'page',
      serviceId,
      channelIds: [channelId],
      severity: 'critical',
    });
    expect(paging).toMatchObject({ kind: 'funnel', state: 'no_data', intervalMinutes: 5 });

    const { monitor, evaluation } = await evaluate(paging.id);
    expect(evaluation).toMatchObject({ state: 'alert', breached: true, value: 20, sample: 10 });
    expect(evaluation.message).toBe('Conversion checkout_started → order_completed 20% is below 30% (10 people entered)');
    expect(monitor).toMatchObject({ state: 'alert', lastValue: 20, lastSample: 10 });
    expect(monitor.lastTriggeredAt).not.toBeNull();

    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({ event: 'notice', title: 'Product metric alert: Checkout conversion', url: `http://opsvorn.test/product-analytics/monitors/${paging.id}` });
    const open = await serviceAlerts();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ source: 'analytics', severity: 'critical' });
    expect(open[0]!.status).not.toBe('resolved');
  });

  it('does not repeat itself, and missing data does not resolve the alert', async () => {
    expect((await evaluate(paging.id)).monitor.state).toBe('alert');
    const later = await runMonitor(h.opsvorn.ctx, paging.id, NOW + 3 * HOUR);
    expect(later.evaluation!.state).toBe('no_data');
    expect(later.monitor.state).toBe('alert');
    expect(hooks).toHaveLength(1);
    expect(await serviceAlerts()).toHaveLength(1);
  });

  it('resolves the page when conversion recovers', async () => {
    const msgs: Json[] = [];
    for (let i = 2; i < 8; i++) msgs.push(track(`c${i}`, 'order_completed', NOW - 40 * MIN + i * 10_000 + 2 * MIN));
    await h.load(msgs);
    const { monitor, evaluation } = await evaluate(paging.id);
    expect(evaluation).toMatchObject({ state: 'ok', value: 80 });
    expect(monitor.state).toBe('ok');
    expect(hooks).toHaveLength(2);
    expect(hooks[1]).toMatchObject({ title: 'Recovered: Checkout conversion' });
    expect((await serviceAlerts())[0]!.status).toBe('resolved');

    const detail = await h.api<AnalyticsMonitor & { history: Array<{ state: MonitorState }> }>('GET', `/analytics/monitors/${paging.id}`);
    expect(detail.history.map((p) => p.state)).toEqual(['alert', 'alert', 'ok', 'alert']);
  });

  it('keeps alerting after a definition change until the next evaluation recovers it', async () => {
    const m = await h.api<AnalyticsMonitor>('POST', '/analytics/monitors', {
      name: 'Conversion under 90%',
      query: { kind: 'funnel', steps: STEPS },
      condition: { type: 'threshold', op: 'below', value: 90 },
      channelIds: [channelId],
    });
    expect((await evaluate(m.id)).monitor.state).toBe('alert');
    const edited = await h.api<AnalyticsMonitor>('PATCH', `/analytics/monitors/${m.id}`, { condition: { type: 'threshold', op: 'below', value: 50 } });
    expect(edited).toMatchObject({ state: 'alert', lastEvaluatedAt: null });
    expect((await evaluate(m.id)).monitor.state).toBe('ok');
    expect(hooks.map((x) => x.title).slice(-2)).toEqual(['Product metric alert: Conversion under 90%', 'Recovered: Conversion under 90%']);
    expect((await h.apiRaw('DELETE', `/analytics/monitors/${m.id}`)).statusCode).toBe(204);
  });

  it('compares with the day before and reports missing data', async () => {
    const { points } = await h.api<{ points: Array<{ ts: string } & MonitorEvaluation> }>('POST', '/analytics/monitors/preview', {
      name: 'Search volume',
      query: { kind: 'insight', series: { event: 'search' } },
      condition: { type: 'change', op: 'drop', pct: 50, compareTo: '1d' },
      windowMinutes: 60,
    });
    expect(points).toHaveLength(24);
    expect(points.at(-1)).toMatchObject({ value: 2, baseline: 10, state: 'alert', breached: true });
    expect(points.at(-1)!.message).toBe('search 2 is 80% lower than a day earlier (10; 2 events)');

    const quiet = await h.api<AnalyticsMonitor>('POST', '/analytics/monitors', {
      name: 'Refunds',
      query: { kind: 'insight', series: { event: 'refund_requested' } },
      condition: { type: 'threshold', op: 'above', value: 5 },
      minSample: 1,
    });
    const { evaluation } = await evaluate(quiet.id);
    expect(evaluation).toMatchObject({ state: 'no_data', breached: false });
    expect(evaluation.message).toBe('Not enough data: 0 events, the monitor needs 1');
  });

  it('runs monitors whose interval has elapsed', async () => {
    await h.api('POST', '/analytics/monitors', { name: 'Signups', query: { kind: 'insight', series: { event: 'signup' } }, condition: { type: 'threshold', op: 'below', value: 1 } });
    expect(await runDueMonitors(h.opsvorn.ctx)).toBe(1);
    expect(await runDueMonitors(h.opsvorn.ctx)).toBe(0);
  });

  it('validates monitors', async () => {
    const base = { name: 'x', query: { kind: 'funnel', steps: STEPS }, condition: { type: 'threshold', op: 'below', value: 30 } };
    expect((await h.apiRaw('POST', '/analytics/monitors', { ...base, action: 'page' })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/analytics/monitors', { ...base, action: 'page', serviceId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/analytics/monitors', { ...base, query: { kind: 'funnel', steps: [STEPS[0]] } })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/analytics/monitors', { ...base, condition: { type: 'change', op: 'drop', pct: 0, compareTo: '1d' } })).statusCode).toBe(400);
  });
});

describe('access', () => {
  it('lets viewers read and analyze, responders build, and admins manage sources', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    const responder = await h.addUser('Rory', 'responder');
    const source = await h.createSource({ name: 'Web', kind: 'browser' });
    const insight = { range: '24h', series: [{ event: 'search' }] };
    const monitor = { name: 'v', query: { kind: 'insight', series: { event: 'search' } }, condition: { type: 'threshold', op: 'below', value: 1 } };

    expect((await h.apiRaw('GET', '/analytics/overview', undefined, '')).statusCode).toBe(401);
    expect((await h.apiRaw('GET', '/analytics/overview', undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', '/analytics/insights', insight, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', '/analytics/monitors', monitor, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PATCH', '/analytics/defs/events', { name: 'search', verified: true }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', '/analytics/segments', { name: 's', definition: { conditions: [] } }, viewer.cookie)).statusCode).toBe(403);
    const masked = (await h.api<{ sources: AnalyticsSource[] }>('GET', '/analytics/sources', undefined, viewer.cookie)).sources[0]!;
    expect(masked.writeKey).not.toBe(source.writeKey);
    expect(masked.writeKey).toContain('…');

    expect((await h.apiRaw('POST', '/analytics/monitors', monitor, responder.cookie)).statusCode).toBe(201);
    expect((await h.api<{ sources: AnalyticsSource[] }>('GET', '/analytics/sources', undefined, responder.cookie)).sources[0]!.writeKey).toBe(source.writeKey);
    expect((await h.apiRaw('POST', `/analytics/sources/${source.id}/test`, undefined, responder.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', '/analytics/sources', { name: 'Nope' }, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('POST', `/analytics/sources/${source.id}/rotate`, undefined, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PUT', '/analytics/settings', { bridge: { enabled: false } }, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `/analytics/sources/${source.id}`, undefined, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `/analytics/sources/${source.id}`)).statusCode).toBe(204);
  });
});
