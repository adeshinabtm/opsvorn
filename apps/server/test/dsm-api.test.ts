// The data streams REST API over pathways built from plain OTLP/JSON messaging spans (no extra
// instrumentation): explore reads, monitors (validation, RBAC, paging and recovery through the alert
// engine) and the JSON intake routes for backlog offsets and Datadog pipeline stats.
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, auditLog } from '../src/db/schema';
import { encodeDdSketch } from '../src/telemetry/datastreams/ddsketch';
import { evaluateDsmMonitors } from '../src/telemetry/datastreams/monitors';
import { processCheckpoints } from '../src/telemetry/datastreams/process';
import { newSpanId, newTraceId } from './apm-fixtures';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
/** Messages start 15 minutes ago, inside the default one-hour range of the reads. */
const T = Math.floor(Date.now() / MIN) * MIN - 15 * MIN;
const MESSAGES = 6;

let h: Harness;
let viewer: string;
let responder: string;
let serviceId: string;

const attrs = (o: Record<string, string | number>) =>
  Object.entries(o).map(([key, v]) => ({ key, value: typeof v === 'string' ? { stringValue: v } : { intValue: String(v) } }));

interface OtlpSpan {
  service: string;
  kind: 'producer' | 'consumer';
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  at: number;
  attributes: Record<string, string | number>;
}

const nanos = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);

function otlpBody(spans: OtlpSpan[]) {
  const byService = new Map<string, OtlpSpan[]>();
  for (const s of spans) byService.set(s.service, [...(byService.get(s.service) ?? []), s]);
  return {
    resourceSpans: [...byService].map(([service, list]) => ({
      resource: { attributes: attrs({ 'service.name': service, 'deployment.environment.name': 'prod' }) },
      scopeSpans: [
        {
          scope: { name: 'test-instrumentation' },
          spans: list.map((s) => ({
            traceId: s.traceId,
            spanId: s.spanId,
            parentSpanId: s.parentSpanId ?? '',
            name: `${s.attributes['messaging.destination.name']} ${s.kind === 'producer' ? 'publish' : 'process'}`,
            kind: s.kind === 'producer' ? 'SPAN_KIND_PRODUCER' : 'SPAN_KIND_CONSUMER',
            startTimeUnixNano: nanos(s.at),
            endTimeUnixNano: nanos(s.at + 3),
            attributes: attrs(s.attributes),
          })),
        },
      ],
    })),
  };
}

const kafka = (topic: string, op: 'publish' | 'process', extra: Record<string, string | number> = {}) => ({
  'messaging.system': 'kafka',
  'messaging.destination.name': topic,
  'messaging.operation.type': op,
  ...extra,
});

/** checkout → orders → payments → payments.completed → notifications, and inventory → a RabbitMQ exchange with a slash → warehouse. */
function pipelineSpans(): OtlpSpan[] {
  const out: OtlpSpan[] = [];
  for (let i = 0; i < MESSAGES; i++) {
    const at = T + i * 10_000;
    const traceId = newTraceId();
    const [p1, c1, p2, c2] = [newSpanId(), newSpanId(), newSpanId(), newSpanId()];
    const offset = 100 + i;
    out.push(
      { service: 'checkout', kind: 'producer', traceId, spanId: p1, at, attributes: kafka('orders', 'publish', { 'messaging.destination.partition.id': '0', 'messaging.kafka.offset': offset, 'messaging.message.body.size': 512 }) },
      {
        service: 'payments',
        kind: 'consumer',
        traceId,
        spanId: c1,
        parentSpanId: p1,
        at: at + 40,
        attributes: kafka('orders', 'process', { 'messaging.consumer.group.name': 'payments-svc', 'messaging.destination.partition.id': '0', 'messaging.kafka.offset': offset }),
      },
      { service: 'payments', kind: 'producer', traceId, spanId: p2, parentSpanId: c1, at: at + 45, attributes: kafka('payments.completed', 'publish') },
      { service: 'notifications', kind: 'consumer', traceId, spanId: c2, parentSpanId: p2, at: at + 100, attributes: kafka('payments.completed', 'process', { 'messaging.consumer.group.name': 'notifications' }) },
    );
    const rabbitTrace = newTraceId();
    const send = newSpanId();
    const rabbit = { 'messaging.system': 'rabbitmq', 'messaging.destination.name': 'warehouse/inventory.updates' };
    out.push(
      { service: 'inventory', kind: 'producer', traceId: rabbitTrace, spanId: send, at: at + 1_000, attributes: { ...rabbit, 'messaging.operation.type': 'publish' } },
      { service: 'warehouse', kind: 'consumer', traceId: rabbitTrace, spanId: newSpanId(), parentSpanId: send, at: at + 1_020, attributes: { ...rabbit, 'messaging.operation.type': 'process' } },
    );
  }
  return out;
}

const get = <T = Json>(path: string, cookie?: string) => h.api<T>('GET', `/data-streams${path}`, undefined, cookie);
const status = async (method: string, path: string, body?: unknown, cookie?: string) => (await h.apiRaw(method, `/data-streams${path}`, body, cookie)).statusCode;

beforeAll(async () => {
  h = await bootIntake();
  viewer = (await h.addUser('Vera', 'viewer')).cookie;
  responder = (await h.addUser('Remy', 'responder')).cookie;
  const me = await h.api('GET', '/auth/me');
  const policy = await h.api('POST', '/escalation-policies', { name: 'Primary', repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: me.id }] }] });
  serviceId = (await h.api('POST', '/services', { name: 'Payments', escalationPolicyId: policy.id })).id;

  const res = await h.send('POST', '/v1/traces', JSON.stringify(otlpBody(pipelineSpans())), { headers: { 'content-type': 'application/json' } });
  expect(res.statusCode, res.body).toBe(200);
  const processed = await processCheckpoints(h.opsvorn.ctx, { now: Date.now() + 15_000 });
  expect(processed).toMatchObject({ claimed: MESSAGES * 6, waiting: 0 });
});

afterAll(async () => {
  await h?.close();
});

describe('explore', () => {
  it('lists filters, the map and the end-to-end pathways', async () => {
    const filters = await get('/filters');
    expect(filters.envs).toEqual(['prod']);
    expect(filters.systems).toEqual(['kafka', 'rabbitmq']);
    expect(filters.services).toEqual(['checkout', 'inventory', 'notifications', 'payments', 'warehouse']);
    expect(filters.queues).toContainEqual({ system: 'rabbitmq', topic: 'warehouse/inventory.updates' });

    const map = await get('/map');
    expect(map.nodes.map((n: Json) => n.id)).toEqual(expect.arrayContaining(['svc:checkout', 'q:kafka/orders', 'svc:payments', 'q:kafka/payments.completed', 'svc:notifications']));
    const consume = map.edges.find((e: Json) => e.kind === 'consume' && e.service === 'payments');
    expect(consume).toMatchObject({ from: 'q:kafka/orders', to: 'svc:payments', group: 'payments-svc', messages: MESSAGES });
    expect(consume.latency.p50).toBeGreaterThan(35);
    expect(consume.latency.p50).toBeLessThan(45);
    const scoped = await get('/map?service=warehouse');
    expect(scoped.edges.every((e: Json) => e.system === 'rabbitmq')).toBe(true);

    const list = await get('/pathways');
    expect(list.total).toBe(3);
    const [longest] = list.pathways;
    expect(longest).toMatchObject({ service: 'notifications', direction: 'in', hops: 4, messages: MESSAGES, sources: 'spans' });
    expect(longest.chain.map((c: Json) => c.service)).toEqual(['checkout', 'payments', 'payments', 'notifications']);
    // Ends at the consumer: about 100 ms from the first publish.
    expect(longest.e2e.p95).toBeGreaterThan(95);
    expect(longest.e2e.p95).toBeLessThan(105);

    expect((await get('/pathways?all=1')).total).toBe(6);
    expect((await get('/pathways?service=warehouse')).pathways).toHaveLength(1);
    expect((await get('/pathways?search=notif')).pathways.map((p: Json) => p.service)).toEqual(['notifications']);
    expect((await get('/pathways?system=rabbitmq')).total).toBe(1);
    // Viewers read everything.
    expect((await get('/pathways', viewer)).total).toBe(3);
  });

  it('details a pathway hop by hop', async () => {
    const { pathways } = await get('/pathways');
    const detail = await get(`/pathways/${pathways[0].hash}`);
    expect(detail.hops.map((x: Json) => `${x.service}:${x.direction}:${x.destination}`)).toEqual([
      'checkout:out:orders',
      'payments:in:orders',
      'payments:out:payments.completed',
      'notifications:in:payments.completed',
    ]);
    expect(detail.hops[1].edge.p50).toBeGreaterThan(35);
    expect(detail.hops[3].edge.p50).toBeGreaterThan(50);
    expect(detail.totals.messages).toBe(MESSAGES);
    expect(detail.slowestHop).toBe(3);
    expect(detail.samples.length).toBeGreaterThan(0);
    expect(detail.samples[0]).toMatchObject({ traceId: expect.stringMatching(/^[0-9a-f]{32}$/), error: false });

    expect(await status('GET', '/pathways/not-a-hash')).toBe(400);
    expect(await status('GET', '/pathways/0123456789abcdef')).toBe(404);
    expect(await status('GET', `/pathways?from=${Date.now()}&to=${Date.now() - 1000}`)).toBe(400);
  });

  it('lists queues with lag from span offsets and details a queue whose name has a slash', async () => {
    const { queues } = await get('/queues');
    const orders = queues.find((q: Json) => q.topic === 'orders');
    expect(orders).toMatchObject({ system: 'kafka', producers: ['checkout'], consumers: [{ group: 'payments-svc', services: ['payments'] }], payloadAvg: 512, fromOffsets: { inRate: false, outRate: false } });
    // Every produced offset was consumed.
    expect(orders.lag).toBe(0);

    const rabbit = await get('/queues/rabbitmq/warehouse/inventory.updates');
    expect(rabbit).toMatchObject({ system: 'rabbitmq', topic: 'warehouse/inventory.updates' });
    expect(rabbit.producers.map((p: Json) => p.service)).toEqual(['inventory']);
    expect(rabbit.groups[0].services).toEqual(['warehouse']);
    expect(rabbit.throughput.length).toBeGreaterThan(0);
    // System aliases resolve: amqp is RabbitMQ.
    expect((await get('/queues/amqp/warehouse/inventory.updates')).topic).toBe('warehouse/inventory.updates');
    expect(await status('GET', '/queues/kafka/nope')).toBe(404);
  });

  it("shows a service's inbound and outbound streams, and setup status", async () => {
    const payments = await get('/services/payments');
    expect(payments.known).toBe(true);
    expect(payments.inbound).toEqual([expect.objectContaining({ system: 'kafka', topic: 'orders', group: 'payments-svc', producers: ['checkout'], messages: MESSAGES })]);
    expect(payments.outbound).toEqual([expect.objectContaining({ topic: 'payments.completed', consumers: [expect.objectContaining({ service: 'notifications', group: 'notifications' })] })]);
    expect((await get('/services/unknown-svc')).known).toBe(false);

    const setup = await get('/setup');
    expect(setup.pathways.total).toBe(6);
    expect(setup.pathways.bySource).toEqual({ spans: 6 });
    expect(setup.systems.map((s: Json) => s.system)).toEqual(['kafka', 'rabbitmq']);
    expect(setup.checkpoints.linked).toBe(MESSAGES * 6);
  });
});

describe('intake', () => {
  it('accepts backlog points with an ingest key and rejects bad ones', async () => {
    const body = { points: [{ system: 'kafka', topic: 'audit', partition: 0, kind: 'produce', value: 10 }] };
    expect((await h.send('POST', '/api/v1/data-streams/backlog', body, { key: null })).statusCode).toBe(401);
    expect((await h.send('POST', '/api/v1/data-streams/backlog', body, { key: 'vgi_not-a-key' })).statusCode).toBe(401);
    const ok = await h.send('POST', '/api/v1/data-streams/backlog', body);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ accepted: 1, written: 1 });
    const old = await h.send('POST', '/api/v1/data-streams/backlog', { points: [{ ...body.points[0], timestamp: Date.now() - 3 * 24 * 3_600_000 }] });
    expect(old.statusCode).toBe(400);
    expect(old.json().error).toMatch(/points\[0\]\.timestamp/);
    expect((await h.send('POST', '/api/v1/data-streams/backlog', { points: [] })).statusCode).toBe(400);
    expect((await h.send('POST', '/api/v1/data-streams/backlog', { points: [{ ...body.points[0], kind: 'bogus' }] })).statusCode).toBe(400);
  });

  it('accepts Datadog pipeline stats as JSON', async () => {
    const at = Date.now() - 2 * MIN;
    const sketch = (seconds: number, n: number) => encodeDdSketch(Array(n).fill(seconds)).toString('base64');
    const payload = {
      Env: 'prod',
      Service: 'billing',
      Lang: 'java',
      Stats: [
        {
          Start: nanos(at),
          Duration: '10000000000',
          Stats: [{ EdgeTags: ['direction:out', 'topic:invoices', 'type:kafka'], Hash: '18446744073709551615', ParentHash: '0', PathwayLatency: sketch(0, 7), EdgeLatency: sketch(0, 7) }],
          Backlogs: [{ Tags: ['partition:0', 'topic:invoices', 'type:kafka_produce'], Value: 41 }],
        },
      ],
    };
    expect((await h.send('POST', '/api/v1/data-streams/pipeline-stats', payload, { key: null })).statusCode).toBe(401);
    const res = await h.send('POST', '/api/v1/data-streams/pipeline-stats', payload);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ points: 1, mapped: 1, messages: 7, backlogs: 1, skipped: 0 });
    expect((await h.send('POST', '/api/v1/data-streams/pipeline-stats', [1, 2])).statusCode).toBe(400);
    const pathways = await get('/pathways?service=billing');
    expect(pathways.pathways).toEqual([expect.objectContaining({ destination: 'invoices', sources: 'dd', messages: 7 })]);
  });

  it('counts the messages of topics and groups nobody traces from their offsets', async () => {
    const now = Date.now();
    const points: Json[] = [];
    for (let i = 0; i <= 10; i++) {
      const timestamp = now - (10 - i) * MIN;
      for (const [partition, rate] of [
        [0, 20],
        [1, 10],
      ] as const) {
        points.push({ system: 'kafka', topic: 'clicks', partition, kind: 'produce', value: rate * 60 * i, timestamp });
        // A batch job committing every five minutes.
        points.push({ system: 'kafka', topic: 'clicks', group: 'loader', partition, kind: 'commit', value: rate * 60 * Math.floor(i / 5) * 5, timestamp });
      }
    }
    const res = await h.send('POST', '/api/v1/data-streams/backlog', { points });
    expect(res.statusCode, res.body).toBe(200);

    const range = `from=${now - 10 * MIN}&to=${now}`;
    const clicks = (await get(`/queues?${range}`)).queues.find((q: Json) => q.topic === 'clicks');
    expect(clicks).toMatchObject({ producers: [], consumers: [{ group: 'loader', services: [] }], inRate: 30, outRate: 30, fromOffsets: { inRate: true, outRate: true } });
    const detail = await get(`/queues/kafka/clicks?${range}`);
    expect(detail.totals).toMatchObject({ inRate: 30, outRate: 30, fromOffsets: { inRate: true, outRate: true } });
    expect(detail.groups).toEqual([expect.objectContaining({ group: 'loader', messages: 18_000, rate: 30, fromOffsets: true })]);
    // Every bucket reads the produce rate, the newest (still filling) one too; the batch job's commits land in two.
    expect(detail.throughput.map((b: Json) => b.produced)).toEqual(detail.throughput.map(() => 30));
    const consumed = detail.throughput.reduce((s: number, b: Json) => s + (b.consumed * detail.step) / 1000, 0);
    expect(consumed).toBeCloseTo(18_000, -1);
  });
});

describe('monitors', () => {
  const lagMonitor = { name: 'Ledger lag', rule: 'lag_seconds', system: 'kafka', topic: 'ledger', group: 'ledger-writer', critical: 300, warning: 120, windowMinutes: 5 };
  const dedupKey = 'dsm:queue:kafka/ledger/ledger-writer:lag_seconds';
  const alertRows = () => h.opsvorn.ctx.db.select().from(alerts).where(and(eq(alerts.serviceId, serviceId), eq(alerts.dedupKey, dedupKey)));
  const monitor = async (id: string) => ((await get('/monitors')).monitors as Json[]).find((m) => m.id === id)!;
  /** The ledger-writer group stalls three hours ago: it commits 1 message/s while 10 messages/s arrive. */
  const t0 = Math.floor(Date.now() / MIN) * MIN - 3 * 60 * MIN;
  const backlog = (points: Json[]) => h.send('POST', '/api/v1/data-streams/backlog', { points });

  it('validates targets and thresholds, and enforces roles', async () => {
    const fail = async (body: Json, match: RegExp, code = 400) => {
      const res = await h.apiRaw('POST', '/data-streams/monitors', body);
      expect(res.statusCode, res.body).toBe(code);
      expect(res.json().error).toMatch(match);
    };
    await fail({ name: 'x', rule: 'lag_seconds', critical: 60 }, /target is required/);
    await fail({ name: 'x', rule: 'lag_seconds', pathway: '0123456789abcdef', critical: 60 }, /target a queue/);
    await fail({ name: 'x', rule: 'e2e_latency', pathway: 'nothex', critical: 60 }, /Invalid pathway hash/);
    await fail({ name: 'x', rule: 'e2e_latency', pathway: '0123456789abcdef', system: 'kafka', topic: 'orders', critical: 60 }, /not both/);
    await fail({ ...lagMonitor, warning: 300 }, /warning threshold/);
    await fail({ name: 'x', rule: 'throughput_drop', system: 'kafka', topic: 'orders', critical: 150 }, /percentages/);
    await fail({ ...lagMonitor, serviceId: '00000000-0000-4000-8000-000000000000' }, /Service not found/);
    await fail({ ...lagMonitor, rule: 'p95' }, /./);

    expect(await status('POST', '/monitors', lagMonitor, viewer)).toBe(403);
    expect(await status('GET', '/monitors', undefined, viewer)).toBe(200);
    // Previews are read-only: viewers may run them.
    const preview = await h.api('POST', '/data-streams/monitors/preview', { rule: 'lag_seconds', system: 'kafka', topic: 'ledger', critical: 300 }, viewer);
    expect(preview).toMatchObject({ state: 'no_data', value: null });
  });

  it('previews an end-to-end latency monitor on a pathway', async () => {
    const { pathways } = await get('/pathways?service=notifications');
    const ev = await h.api('POST', '/data-streams/monitors/preview', { rule: 'e2e_latency', pathway: pathways[0].hash, percentile: 'p95', windowMinutes: 30, critical: 50 });
    expect(ev.state).toBe('alert');
    expect(ev.value).toBeGreaterThan(95);
    expect(ev.detail).toMatch(/p95 end-to-end latency/);
  });

  it('pages on consumer lag in seconds, keeps the page open without data and resolves on recovery', async () => {
    const created = await h.api('POST', '/data-streams/monitors', { ...lagMonitor, serviceId, severity: 'critical', message: 'Ledger is behind' }, responder);
    expect(created).toMatchObject({ name: 'Ledger lag', state: 'ok', target: 'Kafka ledger (group ledger-writer)' });
    expect(await status('POST', '/monitors', { ...lagMonitor, name: 'Again', serviceId })).toBe(409);
    const [entry] = await h.opsvorn.ctx.db.select().from(auditLog).where(and(eq(auditLog.entityType, 'data_streams_monitor'), eq(auditLog.entityId, created.id)));
    expect(entry).toMatchObject({ action: 'create' });

    const points: Json[] = [];
    for (let i = 0; i <= 10; i++) {
      points.push({ system: 'kafka', topic: 'ledger', partition: 0, kind: 'produce', value: 1000 + i * 600, timestamp: t0 + i * MIN });
      points.push({ system: 'kafka', topic: 'ledger', group: 'ledger-writer', partition: 0, kind: 'commit', value: 1000 + i * 60, timestamp: t0 + i * MIN });
    }
    expect((await backlog(points)).statusCode).toBe(200);

    // Offset 1600 (the next to read) was written a minute in: nine minutes behind.
    expect(await evaluateDsmMonitors(h.opsvorn.ctx, t0 + 10 * MIN)).toMatchObject({ failed: 0 });
    const alerting = await monitor(created.id);
    expect(alerting).toMatchObject({ state: 'alert', actedState: 'alert' });
    expect(alerting.value).toBeGreaterThan(530);
    expect(alerting.value).toBeLessThan(550);
    expect(alerting.detail).toMatch(/Group ledger-writer is 9\.0 min behind \(5400 messages/);
    const [page] = await alertRows();
    expect(page).toMatchObject({ status: 'triggered', source: 'data-streams', severity: 'critical' });
    expect(page!.summary).toBe('Ledger lag: Consumer lag on Kafka ledger (group ledger-writer)');
    expect(page!.details).toMatch(/^Ledger is behind\n/);

    // An hour later nothing reports: no data, and the page stays open.
    await evaluateDsmMonitors(h.opsvorn.ctx, t0 + 60 * MIN);
    expect(await monitor(created.id)).toMatchObject({ state: 'no_data', actedState: 'alert' });
    expect((await alertRows()).map((a) => a.status)).toEqual(['triggered']);

    // The group catches up: the page resolves.
    expect(
      (
        await backlog([61, 62].flatMap((m) => [
          { system: 'kafka', topic: 'ledger', partition: 0, kind: 'produce', value: 7000 + (m - 61) * 60, timestamp: t0 + m * MIN },
          { system: 'kafka', topic: 'ledger', group: 'ledger-writer', partition: 0, kind: 'commit', value: 7000 + (m - 61) * 60, timestamp: t0 + m * MIN },
        ]))
      ).statusCode,
    ).toBe(200);
    await evaluateDsmMonitors(h.opsvorn.ctx, t0 + 62 * MIN);
    expect(await monitor(created.id)).toMatchObject({ state: 'ok', actedState: 'ok', value: 0 });
    expect((await alertRows()).map((a) => a.status)).toEqual(['resolved']);

    // Paging again, then deleting the monitor resolves its page.
    await evaluateDsmMonitors(h.opsvorn.ctx, t0 + 10 * MIN);
    expect((await alertRows()).filter((a) => a.status !== 'resolved')).toHaveLength(1);
    const del = await h.apiRaw('DELETE', `/data-streams/monitors/${created.id}`, undefined, responder);
    expect(del.statusCode).toBe(204);
    expect((await alertRows()).every((a) => a.status === 'resolved')).toBe(true);
    expect((await get('/monitors')).monitors.some((m: Json) => m.id === created.id)).toBe(false);
    expect(await status('DELETE', `/monitors/${created.id}`)).toBe(404);
  });

  it('updates monitors: a disabled or retargeted monitor drops its page', async () => {
    const created = await h.api('POST', '/data-streams/monitors', { ...lagMonitor, serviceId });
    await evaluateDsmMonitors(h.opsvorn.ctx, t0 + 10 * MIN);
    expect((await alertRows()).filter((a) => a.status !== 'resolved')).toHaveLength(1);

    const renamed = await h.api('PATCH', `/data-streams/monitors/${created.id}`, { name: 'Ledger writer lag' });
    expect(renamed).toMatchObject({ name: 'Ledger writer lag', state: 'alert' });
    expect((await alertRows()).filter((a) => a.status !== 'resolved')).toHaveLength(1);

    const disabled = await h.api('PATCH', `/data-streams/monitors/${created.id}`, { enabled: false });
    expect(disabled).toMatchObject({ enabled: false, state: 'ok', actedState: 'ok', value: null });
    expect((await alertRows()).every((a) => a.status === 'resolved')).toBe(true);

    expect(await status('PATCH', `/monitors/${created.id}`, { warning: 400 })).toBe(400);
    expect(await status('PATCH', `/monitors/${created.id}`, { name: 'x' }, viewer)).toBe(403);
    expect(await status('PATCH', '/monitors/00000000-0000-4000-8000-000000000000', { name: 'x' })).toBe(404);
  });
});
