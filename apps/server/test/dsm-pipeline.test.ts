// Data Streams Monitoring end to end inside one Opsvorn: messaging spans → checkpoints (writeSpans hook)
// → linking (processCheckpoints) → pathways, stats, backlog and data_streams.* metrics; Datadog
// pipeline stats mapped onto the same pathways.
import { gzipSync } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { ingestKeys } from '../src/db/schema';
import { encodeDdSketch } from '../src/telemetry/datastreams/ddsketch';
import { emitLagMetrics, dsmMetricSeriesCount } from '../src/telemetry/datastreams/metrics';
import { processCheckpoints } from '../src/telemetry/datastreams/process';
import { ingestPipelineStats, resolveDdPending } from '../src/telemetry/datastreams/pipeline-stats';
import { listPathways, listQueues, pathwayDetail, serviceStreams } from '../src/telemetry/datastreams/queries';
import { pathwayName } from '../src/telemetry/datastreams/read';
import { rows } from '../src/telemetry/datastreams/sql';
import { generateIngestKey } from '../src/telemetry/intake/keys';
import { writeSpans } from '../src/telemetry/traces/store';
import { encodeMsgpack } from '../src/telemetry/wire/msgpack';
import type { SpanInput } from '../src/telemetry/types';
import { newSpanId, newTraceId, span } from './apm-fixtures';

type Opsvorn = Awaited<ReturnType<typeof createOpsvorn>>;

const MIN = 60_000;
/** A minute boundary 20 minutes ago: every span of a test starts inside this minute or shortly after. */
const base = () => Math.floor(Date.now() / MIN) * MIN - 20 * MIN;
const us = (ms: number) => Math.round(ms * 1000);

function produce(service: string, topic: string, p: { at: number; traceId?: string; spanId?: string; parentSpanId?: string | null; partition?: number; offset?: number; system?: string; attrs?: Record<string, unknown> }): SpanInput {
  return span({
    service,
    kind: 'producer',
    name: `${topic} publish`,
    traceId: p.traceId ?? newTraceId(),
    spanId: p.spanId ?? newSpanId(),
    parentSpanId: p.parentSpanId ?? null,
    startUs: us(p.at),
    durationUs: 2_000,
    attributes: {
      'messaging.system': p.system ?? 'kafka',
      'messaging.destination.name': topic,
      'messaging.operation.type': 'publish',
      ...(p.partition !== undefined ? { 'messaging.destination.partition.id': String(p.partition) } : {}),
      ...(p.offset !== undefined ? { 'messaging.kafka.message.offset': p.offset } : {}),
      'messaging.message.body.size': 300,
      ...p.attrs,
    },
  });
}

function consume(
  service: string,
  topic: string,
  group: string,
  p: { at: number; traceId?: string; spanId?: string; parentSpanId?: string | null; partition?: number; offset?: number; system?: string; links?: SpanInput['links']; op?: string; attrs?: Record<string, unknown> },
): SpanInput {
  return span({
    service,
    kind: 'consumer',
    name: `${topic} ${p.op ?? 'process'}`,
    traceId: p.traceId ?? newTraceId(),
    spanId: p.spanId ?? newSpanId(),
    parentSpanId: p.parentSpanId ?? null,
    startUs: us(p.at),
    durationUs: 5_000,
    links: p.links ?? [],
    attributes: {
      'messaging.system': p.system ?? 'kafka',
      'messaging.destination.name': topic,
      'messaging.operation.type': p.op ?? 'process',
      ...(group ? { 'messaging.consumer.group.name': group } : {}),
      ...(p.partition !== undefined ? { 'messaging.destination.partition.id': String(p.partition) } : {}),
      ...(p.offset !== undefined ? { 'messaging.kafka.message.offset': p.offset } : {}),
      ...p.attrs,
    },
  });
}

let opsvorn: Opsvorn;
beforeEach(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
});
afterEach(async () => {
  await opsvorn.close();
});

/** Checkpoints become due 10 s after they are written; `later` moves the processing clock further. */
const proc = (later = 15_000) => processCheckpoints(opsvorn.ctx, { now: Date.now() + later });
const range = () => ({ from: base() - 5 * MIN, to: Date.now() });

async function write(spans: SpanInput[]) {
  const res = await writeSpans(opsvorn.ctx, spans);
  expect(res.rejected).toBe(0);
}

describe('pathways from messaging spans', () => {
  it('links a consume to its producer: one hop, edge latency, offsets', async () => {
    const t = base() + 5_000;
    const traceId = newTraceId();
    const send = produce('checkout', 'orders', { at: t, traceId, partition: 0, offset: 41 });
    const recv = consume('payments', 'orders', 'payments-svc', { at: t + 250, traceId, parentSpanId: send.spanId, partition: 0, offset: 41 });
    await write([send, recv]);

    const r = await proc();
    expect(r).toMatchObject({ claimed: 2, origins: 1, linked: 1, waiting: 0, unlinked: 0 });
    expect(await proc()).toMatchObject({ claimed: 0 });

    const list = await listPathways(opsvorn.ctx, range());
    // The publish is part of the consume's pathway, so only the end-to-end pathway is listed.
    expect(list.pathways).toHaveLength(1);
    const p = list.pathways[0]!;
    expect(p).toMatchObject({ service: 'payments', direction: 'in', destination: 'orders', group: 'payments-svc', hops: 2, messages: 1, unlinked: 0 });
    expect(pathwayName(p.chain)).toBe('checkout → orders → payments');
    expect(p.edge.p50! / 250).toBeGreaterThan(0.97);
    expect(p.edge.p50! / 250).toBeLessThan(1.03);
    expect((await listPathways(opsvorn.ctx, { ...range(), all: true })).pathways).toHaveLength(2);

    // Produce offset 41 → high watermark 42; the consumer committed 42 (the next to read).
    const backlog = await rows<{ kind: string; value: number; group_name: string }>(opsvorn.ctx.db, sql`select kind, value, group_name from dsm_backlog where topic = 'orders' order by kind`);
    expect(backlog.map((b) => [b.kind, Number(b.value), b.group_name])).toEqual([
      ['commit', 42, 'payments-svc'],
      ['produce', 42, ''],
    ]);

    const queues = await listQueues(opsvorn.ctx, range());
    expect(queues.queues).toHaveLength(1);
    expect(queues.queues[0]).toMatchObject({ system: 'kafka', topic: 'orders', producers: ['checkout'], consumers: [{ group: 'payments-svc', services: ['payments'] }] });

    const svc = await serviceStreams(opsvorn.ctx, 'payments', range());
    expect(svc.inbound).toHaveLength(1);
    expect(svc.inbound[0]).toMatchObject({ topic: 'orders', group: 'payments-svc', producers: ['checkout'], messages: 1 });

    const series = await dsmMetricSeriesCount(opsvorn.ctx);
    expect(series['data_streams.throughput']).toBeGreaterThanOrEqual(2);
    expect(series['data_streams.latency']).toBeGreaterThanOrEqual(1);
    expect(series['data_streams.payload_size']).toBeGreaterThanOrEqual(1);
  });

  it('follows a message through a service: consume → work → publish → consume (across batches)', async () => {
    const t = base() + 5_000;
    const traceId = newTraceId();
    const send = produce('checkout', 'orders', { at: t, traceId });
    const recv = consume('payments', 'orders', 'payments-svc', { at: t + 100, traceId, parentSpanId: send.spanId });
    await write([send, recv]);
    expect(await proc()).toMatchObject({ origins: 1, linked: 1 });

    // The rest of the trace arrives later: the publish is two levels below the consume.
    const work = span({ service: 'payments', kind: 'internal', name: 'charge card', traceId, parentSpanId: recv.spanId, startUs: us(t + 110), durationUs: 300_000 });
    const send2 = produce('payments', 'payments.completed', { at: t + 400, traceId, parentSpanId: work.spanId });
    const recv2 = consume('search-indexer', 'payments.completed', 'indexer', { at: t + 900, traceId, parentSpanId: send2.spanId });
    await write([work, send2, recv2]);
    expect(await proc()).toMatchObject({ claimed: 2, linked: 2, origins: 0, waiting: 0 });

    const list = await listPathways(opsvorn.ctx, range());
    const longest = list.pathways[0]!;
    expect(longest.hops).toBe(4);
    expect(pathwayName(longest.chain)).toBe('checkout → orders → payments → payments.completed → search-indexer');
    // End to end: from the first publish to the last consume.
    expect(longest.e2e.p50! / 900).toBeGreaterThan(0.97);
    expect(longest.e2e.p50! / 900).toBeLessThan(1.03);

    const detail = await pathwayDetail(opsvorn.ctx, longest.hash, range());
    expect(detail).not.toBeNull();
    expect(detail!.hops.map((h) => `${h.service}:${h.direction}:${h.destination}`)).toEqual([
      'checkout:out:orders',
      'payments:in:orders',
      'payments:out:payments.completed',
      'search-indexer:in:payments.completed',
    ]);
    // In-service time of payments (consume → publish) and the queue time of payments.completed.
    expect(detail!.hops[2]!.edge.p50! / 300).toBeGreaterThan(0.97);
    expect(detail!.hops[3]!.edge.p50! / 500).toBeLessThan(1.03);
  });

  it('counts batch consumers once per linked producer', async () => {
    const t = base() + 5_000;
    const sends = [0, 1, 2].map((i) => produce('payments', 'payments.completed', { at: t + i * 10 }));
    const batch = consume('search-indexer', 'payments.completed', 'indexer', {
      at: t + 1_000,
      links: sends.map((s) => ({ traceId: s.traceId, spanId: s.spanId, attributes: {} })),
      attrs: { 'messaging.batch.message_count': 3 },
    });
    await write([...sends, batch]);
    expect(await proc()).toMatchObject({ claimed: 4, origins: 3, linked: 1 });
    const list = await listPathways(opsvorn.ctx, range());
    expect(list.pathways).toHaveLength(1);
    expect(list.pathways[0]).toMatchObject({ service: 'search-indexer', messages: 3, hops: 2 });
  });

  it('counts per-message process spans under a receive span once', async () => {
    const t = base() + 5_000;
    const sends = [0, 1].map((i) => produce('notifications', 'email-jobs', { at: t + i * 10, system: 'aws_sqs' }));
    const receive = consume('mailer', 'email-jobs', '', {
      at: t + 500,
      system: 'aws_sqs',
      op: 'receive',
      links: sends.map((s) => ({ traceId: s.traceId, spanId: s.spanId, attributes: {} })),
    });
    const handlers = [0, 1].map((i) => consume('mailer', 'email-jobs', '', { at: t + 510 + i, system: 'aws_sqs', traceId: receive.traceId, parentSpanId: receive.spanId }));
    await write([...sends, receive, ...handlers]);
    expect(await proc()).toMatchObject({ claimed: 5, origins: 2, waiting: 0 });
    const list = await listPathways(opsvorn.ctx, range());
    expect(list.pathways).toHaveLength(1);
    expect(list.pathways[0]).toMatchObject({ system: 'sqs', destination: 'email-jobs', service: 'mailer', messages: 2 });
  });

  it('waits for a late producer, then starts the pathway at the queue', async () => {
    const t = base() + 5_000;
    const lost = consume('payments', 'orders', 'payments-svc', { at: t, parentSpanId: newSpanId() });
    await write([lost]);
    expect(await proc()).toMatchObject({ claimed: 1, waiting: 1 });
    expect((await listPathways(opsvorn.ctx, range())).pathways).toHaveLength(0);

    // The producer arrives within the window: linked (the first consume is still waiting).
    const traceId = newTraceId();
    const late = consume('payments', 'orders', 'payments-svc', { at: t + 1_000, traceId, parentSpanId: 'aaaaaaaaaaaaaaa1' });
    await write([late]);
    await write([produce('checkout', 'orders', { at: t + 900, traceId, spanId: 'aaaaaaaaaaaaaaa1' })]);
    expect(await proc(30_000)).toMatchObject({ claimed: 3, origins: 1, linked: 1, waiting: 1 });

    // Nothing ever arrives for the first one: after 10 minutes it counts as unlinked.
    expect(await proc(11 * MIN)).toMatchObject({ claimed: 1, unlinked: 1, waiting: 0 });
    const list = await listPathways(opsvorn.ctx, range());
    const root = list.pathways.find((p) => p.hops === 1)!;
    expect(root).toMatchObject({ service: 'payments', direction: 'in', messages: 1, unlinked: 1 });
    expect(pathwayName(root.chain)).toBe('orders → payments');
  });

  it('reads consumer lag from offsets and emits lag metrics', async () => {
    const t = base() + 5_000;
    const spans: SpanInput[] = [];
    // 20 publishes of 30 messages each (one every 30 s, 1 message/s); payments committed up to offset 300.
    for (let i = 0; i < 20; i++) {
      const traceId = newTraceId();
      const send = produce('checkout', 'orders', { at: t + i * 30_000, traceId, partition: 0, offset: i * 30 + 29 });
      spans.push(send);
      if (i < 10) spans.push(consume('payments', 'orders', 'payments-svc', { at: t + i * 30_000 + 50, traceId, parentSpanId: send.spanId, partition: 0, offset: i * 30 + 29 }));
    }
    await write(spans);
    await proc();
    const now = t + 20 * 30_000;
    expect(await emitLagMetrics(opsvorn.ctx, now)).toBeGreaterThanOrEqual(1);
    const series = await dsmMetricSeriesCount(opsvorn.ctx);
    expect(series['data_streams.lag_offsets']).toBe(1);
    expect(series['data_streams.lag_seconds']).toBe(1);
    const queues = await listQueues(opsvorn.ctx, { from: t - MIN, to: now, now });
    expect(queues.queues[0]).toMatchObject({ topic: 'orders', lag: 300 });
    // The next message to read (offset 300) was produced around t + 271 s at 1 message/s: ~329 s behind.
    expect(queues.queues[0]!.maxLagSeconds).toBeGreaterThan(320);
    expect(queues.queues[0]!.maxLagSeconds).toBeLessThan(340);
  });
});

describe('Datadog pipeline stats', () => {
  const ns = (ms: number) => BigInt(ms) * 1_000_000n;
  const point = (edgeTags: string[], hash: bigint | string, parent: bigint | string, seconds: { path: number; edge: number }, n: number, extra: Record<string, unknown> = {}) => ({
    EdgeTags: edgeTags,
    Hash: hash,
    ParentHash: parent,
    PathwayLatency: encodeDdSketch(Array(n).fill(seconds.path)),
    EdgeLatency: encodeDdSketch(Array(n).fill(seconds.edge)).toString('base64'),
    PayloadSize: new Uint8Array(encodeDdSketch(Array(n).fill(512))),
    TimestampType: 'current',
    ...extra,
  });
  const payload = (service: string, at: number, points: unknown[], backlogs: unknown[] = []) => ({
    Env: 'prod',
    Service: service,
    Lang: 'go',
    TracerVersion: '1.70.0',
    Stats: [{ Start: ns(at), Duration: ns(10_000), Stats: points, Backlogs: backlogs }],
  });

  it('maps hashes onto pathways, waits for unknown parents and keeps the offsets', async () => {
    const t = base() + 10_000;
    const consumed = point(['direction:in', 'group:payments-svc', 'topic:orders', 'type:kafka'], '9002', '9001', { path: 0.12, edge: 0.1 }, 40);
    // The consumer's tracer reported first: its parent hash is not known yet.
    const first = await ingestPipelineStats(opsvorn.ctx, payload('payments', t, [consumed, { ...consumed, TimestampType: 'origin' }]));
    expect(first).toMatchObject({ points: 1, pending: 1, mapped: 0, skipped: 1 });
    const second = await ingestPipelineStats(
      opsvorn.ctx,
      payload('checkout', t, [point(['direction:out', 'topic:orders', 'type:kafka'], 9001n, 0n, { path: 0.002, edge: 0.002 }, 40)], [
        { Tags: ['partition:0', 'topic:orders', 'type:kafka_produce'], Value: 999n },
        { Tags: ['consumer_group:payments-svc', 'partition:0', 'topic:orders', 'type:kafka_commit'], Value: 900 },
      ]),
    );
    expect(second).toMatchObject({ points: 1, mapped: 1, pending: 0, backlogs: 2 });
    expect(await resolveDdPending(opsvorn.ctx)).toEqual({ mapped: 1, remaining: 0 });

    const list = await listPathways(opsvorn.ctx, range());
    expect(list.pathways).toHaveLength(1);
    const p = list.pathways[0]!;
    expect(p).toMatchObject({ service: 'payments', hops: 2, messages: 40, sources: 'dd' });
    expect(pathwayName(p.chain)).toBe('checkout → orders → payments');
    expect(p.e2e.p50! / 120).toBeGreaterThan(0.96);
    expect(p.e2e.p50! / 120).toBeLessThan(1.04);

    const backlog = await rows<{ kind: string; value: number }>(opsvorn.ctx.db, sql`select kind, value from dsm_backlog where topic = 'orders' and source = 'dd' order by kind`);
    expect(backlog.map((b) => [b.kind, Number(b.value)])).toEqual([
      ['commit', 900],
      ['produce', 1000],
    ]);
    expect((await dsmMetricSeriesCount(opsvorn.ctx))['data_streams.throughput']).toBeGreaterThanOrEqual(2);
  });

  it('accepts gzip msgpack on /v0.1/pipeline_stats where tracers find their agent', async () => {
    const key = generateIngestKey();
    await opsvorn.ctx.db.insert(ingestKeys).values({ name: 'DSM tracer', prefix: key.prefix, keyHash: key.hash });
    const t = base() + 10_000;
    const body = gzipSync(encodeMsgpack(payload('checkout', t, [point(['direction:out', 'topic:invoices', 'type:kafka'], 5001n, 0n, { path: 0.003, edge: 0.003 }, 12)])));
    const headers = { 'content-type': 'application/msgpack', 'content-encoding': 'gzip' };
    const res = await opsvorn.app.inject({ method: 'POST', url: `/datadog/${key.token}/v0.1/pipeline_stats`, headers, payload: body });
    expect(res.statusCode).toBe(202);
    expect((await opsvorn.app.inject({ method: 'POST', url: '/datadog/vgi_nope/v0.1/pipeline_stats', headers, payload: body })).statusCode).toBe(401);
    const list = await listPathways(opsvorn.ctx, range());
    expect(list.pathways).toEqual([expect.objectContaining({ service: 'checkout', destination: 'invoices', messages: 12, sources: 'dd' })]);
  });

  it('starts a pathway when the parent never arrives', async () => {
    const t = base() + 10_000;
    const now = Date.now();
    const r = await ingestPipelineStats(opsvorn.ctx, payload('payments', t, [point(['direction:in', 'group:g', 'topic:refunds', 'type:kafka'], '77', '76', { path: 0.05, edge: 0.05 }, 5)]), { now });
    expect(r.pending).toBe(1);
    expect(await resolveDdPending(opsvorn.ctx, { now: now + MIN })).toEqual({ mapped: 0, remaining: 1 });
    expect(await resolveDdPending(opsvorn.ctx, { now: now + 11 * MIN })).toEqual({ mapped: 1, remaining: 0 });
    const list = await listPathways(opsvorn.ctx, range());
    expect(list.pathways[0]).toMatchObject({ destination: 'refunds', hops: 1, messages: 5 });
  });

  it('prefers tracer stats over span-derived counts for the same node and minute', async () => {
    const t = base() + 5_000;
    const traceId = newTraceId();
    const send = produce('checkout', 'orders', { at: t, traceId });
    await write([send, consume('payments', 'orders', 'payments-svc', { at: t + 100, traceId, parentSpanId: send.spanId })]);
    await proc();
    expect((await listPathways(opsvorn.ctx, range())).pathways[0]).toMatchObject({ messages: 1 });

    await ingestPipelineStats(opsvorn.ctx, payload('checkout', t + 5_000, [point(['direction:out', 'topic:orders', 'type:kafka'], '501', '0', { path: 0, edge: 0 }, 25)]));
    await ingestPipelineStats(opsvorn.ctx, payload('payments', t + 5_000, [point(['direction:in', 'group:payments-svc', 'topic:orders', 'type:kafka'], '502', '501', { path: 0.2, edge: 0.2 }, 25)]));
    const list = await listPathways(opsvorn.ctx, range());
    expect(list.pathways).toHaveLength(1);
    // 25 from the tracer, not 26: the sampled span is one of those messages.
    expect(list.pathways[0]).toMatchObject({ messages: 25, hops: 2 });
  });

  it('ignores malformed payloads', async () => {
    expect(await ingestPipelineStats(opsvorn.ctx, null)).toMatchObject({ points: 0 });
    const old = await ingestPipelineStats(opsvorn.ctx, payload('x', Date.now() - 3 * 24 * 3_600_000, [point(['direction:in', 'topic:a', 'type:kafka'], '1', '0', { path: 1, edge: 1 }, 1)]));
    expect(old).toMatchObject({ points: 0, skipped: 1 });
    const bad = await ingestPipelineStats(opsvorn.ctx, payload('x', Date.now(), [{ EdgeTags: ['direction:in', 'topic:a'], Hash: 'zz', ParentHash: '0' }]));
    expect(bad).toMatchObject({ points: 0, skipped: 1 });
  });
});
