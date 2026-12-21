// Data Streams Monitoring: pure building blocks (hashing, sketches, DDSketch decoding, checkpoint
// extraction from OpenTelemetry and Datadog spans, pathway names and lag math).
import { describe, expect, it } from 'vitest';
import { decodeDdSketch, encodeDdSketch } from '../src/telemetry/datastreams/ddsketch';
import { extractCheckpoint } from '../src/telemetry/datastreams/extract';
import { buildBacklog, groupLagAt, groupLagTimeline, lagSecondsAt, offsetCounts, offsetRates, timeAtOffset, type BacklogRow } from '../src/telemetry/datastreams/lag';
import { fnv64, nodeHash, pathwayHash } from '../src/telemetry/datastreams/model';
import { ddBacklog, ddNode } from '../src/telemetry/datastreams/pipeline-stats';
import { pathwayName } from '../src/telemetry/datastreams/read';
import { sketchAddValue, sketchCount, sketchHistogram, sketchMean, sketchMerge, sketchQuantile, type Sketch } from '../src/telemetry/datastreams/sketch';
import { normalizeSpan, type NormalizedSpan } from '../src/telemetry/traces/derive';
import type { SpanInput } from '../src/telemetry/types';
import { span } from './apm-fixtures';

function fnvReference(input: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of Buffer.from(input, 'utf8')) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

/** Deterministic pseudo-random numbers (xorshift) so accuracy assertions never flake. */
function rng(seed = 42) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x1_0000_0000;
  };
}

function exactQuantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
}

function normalized(p: Partial<SpanInput> & Pick<SpanInput, 'service'>): NormalizedSpan {
  const res = normalizeSpan(span(p));
  if (!res.ok) throw new Error(res.error);
  return res.span;
}

describe('pathway hashing', () => {
  it('is FNV-1a 64 (published vectors and a BigInt reference)', () => {
    expect(fnv64('')).toBe('cbf29ce484222325');
    expect(fnv64('a')).toBe('af63dc4c8601ec8c');
    expect(fnv64('foobar')).toBe('85944171f73967e8');
    const next = rng(7);
    for (let i = 0; i < 200; i++) {
      const s = Array.from({ length: Math.floor(next() * 40) }, () => String.fromCharCode(32 + Math.floor(next() * 400))).join('');
      expect(fnv64(s)).toBe(fnvReference(s));
    }
  });

  it('chains pathway hashes through the parent', () => {
    const produce = { service: 'checkout', direction: 'out' as const, system: 'kafka', destination: 'orders', group: '' };
    const consume = { service: 'payments', direction: 'in' as const, system: 'kafka', destination: 'orders', group: 'payments-svc' };
    const root = pathwayHash('', produce);
    expect(root).toMatch(/^[0-9a-f]{16}$/);
    expect(pathwayHash(root, consume)).not.toBe(pathwayHash('', consume));
    expect(nodeHash(consume)).not.toBe(nodeHash({ ...consume, group: 'other' }));
  });
});

describe('latency sketches', () => {
  const next = rng(1);
  // Log-normal-ish latencies from 0.1 ms to several seconds.
  const values = Array.from({ length: 20_000 }, () => Math.exp(next() * 6 + next() * 4 - 2));
  const sorted = [...values].sort((a, b) => a - b);

  it('keeps quantiles within the relative accuracy', () => {
    const s: Sketch = {};
    for (const v of values) sketchAddValue(s, v);
    expect(sketchCount(s)).toBe(values.length);
    for (const q of [0.5, 0.75, 0.9, 0.95, 0.99, 0.999]) {
      const want = exactQuantile(sorted, q);
      const got = sketchQuantile(s, q)!;
      expect(Math.abs(got - want) / want).toBeLessThan(0.021);
    }
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    expect(Math.abs(sketchMean(s)! - mean) / mean).toBeLessThan(0.02);
  });

  it('merges exactly (a merged sketch equals the sketch of all values)', () => {
    const a: Sketch = {};
    const b: Sketch = {};
    const all: Sketch = {};
    values.forEach((v, i) => {
      sketchAddValue(i % 3 ? a : b, v);
      sketchAddValue(all, v);
    });
    expect(sketchMerge(a, b)).toEqual(all);
    expect(sketchQuantile(a, 0.99)).toBe(sketchQuantile(all, 0.99));
  });

  it('counts zeros and weights, and exports a histogram metric', () => {
    const s: Sketch = {};
    sketchAddValue(s, 0, 5);
    sketchAddValue(s, 10, 3);
    expect(sketchCount(s)).toBe(8);
    expect(sketchQuantile(s, 0.5)).toBe(0);
    const h = sketchHistogram(s)!;
    expect(h.counts.length).toBe(h.bounds.length + 1);
    expect(h.counts.reduce((x, y) => x + y, 0)).toBe(8);
  });
});

describe('DDSketch decoding (Datadog pipeline stats)', () => {
  const next = rng(3);
  const seconds = Array.from({ length: 5000 }, () => Math.exp(next() * 7 - 6)); // 2.5 ms … 2.7 s
  const sortedMs = seconds.map((v) => v * 1000).sort((a, b) => a - b);

  for (const indexing of ['floor', 'ceil'] as const) {
    for (const sparse of [false, true]) {
      it(`round-trips ${indexing} indexing with a ${sparse ? 'sparse' : 'contiguous'} store`, () => {
        const into: Sketch = {};
        const count = decodeDdSketch(encodeDdSketch([...seconds, 0, 0], { indexing, sparse }), into, { scale: 1000, indexing });
        expect(count).toBe(seconds.length + 2);
        expect(sketchCount(into)).toBe(seconds.length + 2);
        for (const q of [0.5, 0.9, 0.99]) {
          const want = exactQuantile([0, 0, ...sortedMs], q);
          const got = sketchQuantile(into, q)!;
          expect(Math.abs(got - want) / want).toBeLessThan(0.035);
        }
      });
    }
  }

  it('rejects garbage', () => {
    expect(() => decodeDdSketch(Buffer.from([0x0a, 0x09, 0x09, 0, 0, 0, 0, 0, 0, 0xf0, 0xbf]), {}, {})).toThrow();
  });

  it('maps edge tags and backlogs to nodes and offsets', () => {
    expect(ddNode('payments', ['direction:in', 'group:payments-svc', 'topic:orders', 'type:kafka'])).toEqual({
      service: 'payments',
      direction: 'in',
      system: 'kafka',
      destination: 'orders',
      group: 'payments-svc',
    });
    expect(ddNode('notifications', ['direction:out', 'topic:https://sqs.us-east-1.amazonaws.com/123/email-jobs', 'type:sqs'])?.destination).toBe('email-jobs');
    expect(ddNode('inventory', ['direction:out', 'exchange:inventory', 'has_routing_key:true', 'type:rabbitmq'])?.destination).toBe('inventory');
    expect(ddNode('x', ['topic:orders', 'type:kafka'])).toBeNull();
    expect(ddBacklog(['partition:2', 'topic:orders', 'type:kafka_produce'], 41n, 'prod', 1000)).toMatchObject({ kind: 'produce', partition: 2, value: 42 });
    expect(ddBacklog(['consumer_group:payments-svc', 'partition:2', 'topic:orders', 'type:kafka_commit'], 40, 'prod', 1000)).toMatchObject({
      kind: 'commit',
      group: 'payments-svc',
      value: 40,
    });
    expect(ddBacklog(['partition:2', 'topic:orders', 'type:kafka_commit'], 40, 'prod', 1000)).toBeNull();
  });
});

describe('checkpoint extraction', () => {
  it('reads OpenTelemetry messaging attributes (new and old conventions)', () => {
    const produce = extractCheckpoint(
      normalized({
        service: 'checkout',
        kind: 'producer',
        name: 'orders publish',
        attributes: {
          'messaging.system': 'kafka',
          'messaging.destination.name': 'orders',
          'messaging.operation.type': 'publish',
          'messaging.destination.partition.id': '3',
          'messaging.kafka.message.offset': 1200,
          'messaging.message.body.size': 512,
        },
      }),
    );
    expect(produce).toMatchObject({ direction: 'out', system: 'kafka', destination: 'orders', partition: 3, offset: 1200, payloadBytes: 512, group: '', messages: 1 });

    const consume = extractCheckpoint(
      normalized({
        service: 'payments',
        kind: 'consumer',
        name: 'orders process',
        attributes: { 'messaging.system': 'kafka', 'messaging.destination': 'orders', 'messaging.kafka.consumer_group': 'payments-svc', 'messaging.kafka.partition': 3 },
      }),
    );
    expect(consume).toMatchObject({ direction: 'in', destination: 'orders', group: 'payments-svc', partition: 3 });

    const settle = normalized({ service: 'payments', kind: 'client', attributes: { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders', 'messaging.operation.type': 'settle' } });
    expect(extractCheckpoint(settle)).toBeNull();
    expect(extractCheckpoint(normalized({ service: 'web', kind: 'server', attributes: { 'http.method': 'GET' } }))).toBeNull();
  });

  it('reads Datadog tracer tags (Kafka, RabbitMQ, SQS)', () => {
    const kafka = extractCheckpoint(
      normalized({
        service: 'payments',
        kind: 'consumer',
        name: 'kafka.consume',
        attributes: { component: 'kafkajs', 'kafka.topic': 'orders', 'kafka.group': 'payments-svc', 'kafka.partition': 1 },
      }),
    );
    expect(kafka).toMatchObject({ system: 'kafka', direction: 'in', destination: 'orders', group: 'payments-svc', partition: 1 });

    const rabbit = extractCheckpoint(
      normalized({ service: 'inventory', kind: 'producer', name: 'amqp.command', attributes: { 'amqp.command': 'basic.publish', 'amqp.exchange': 'inventory.updates', 'amqp.routing_key': 'sku.*' } }),
    );
    expect(rabbit).toMatchObject({ system: 'rabbitmq', direction: 'out', destination: 'inventory.updates' });

    const sqs = extractCheckpoint(
      normalized({
        service: 'notifications',
        kind: 'client',
        name: 'aws.request',
        attributes: { 'aws.service': 'sqs', 'aws.operation': 'SendMessage', queue_url: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-jobs' },
      }),
    );
    expect(sqs).toMatchObject({ system: 'sqs', direction: 'out', destination: 'email-jobs' });
  });

  it('records batch links and the batch size', () => {
    const traceId = 'a'.repeat(32);
    const batch = extractCheckpoint(
      normalized({
        service: 'search-indexer',
        kind: 'consumer',
        traceId,
        attributes: { 'messaging.system': 'kafka', 'messaging.destination.name': 'payments.completed', 'messaging.batch.message_count': 50 },
        links: [
          { traceId: 'b'.repeat(32), spanId: '1'.repeat(16), attributes: {} },
          { traceId: 'c'.repeat(32), spanId: '2'.repeat(16), attributes: {} },
          { traceId: 'c'.repeat(32), spanId: '2'.repeat(16), attributes: {} },
        ],
      }),
    );
    expect(batch?.links).toHaveLength(2);
    expect(batch?.messages).toBe(2);
    const counted = extractCheckpoint(normalized({ service: 's', kind: 'consumer', attributes: { 'messaging.system': 'sqs', 'messaging.destination.name': 'q', 'messaging.batch.message_count': 10 } }));
    expect(counted?.messages).toBe(10);
  });
});

describe('pathway names', () => {
  it('alternates services and queues', () => {
    const chain = [
      { service: 'checkout', direction: 'out', system: 'kafka', destination: 'orders', group: '' },
      { service: 'payments', direction: 'in', system: 'kafka', destination: 'orders', group: 'payments-svc' },
      { service: 'payments', direction: 'out', system: 'kafka', destination: 'payments.completed', group: '' },
      { service: 'search-indexer', direction: 'in', system: 'kafka', destination: 'payments.completed', group: 'indexer' },
    ];
    expect(pathwayName(chain)).toBe('checkout → orders → payments → payments.completed → search-indexer');
    expect(pathwayName(chain.slice(1, 2))).toBe('orders → payments');
  });
});

describe('consumer lag math', () => {
  const t0 = 1_700_000_000_000;
  const MIN = 60_000;

  it('turns committed offsets into seconds behind the producer', () => {
    // 10 messages per second for 10 minutes.
    const produce = Array.from({ length: 11 }, (_, i) => ({ at: t0 + i * MIN, value: i * 600 }));
    expect(timeAtOffset(produce, 3000)).toBe(t0 + 5 * MIN);
    expect(timeAtOffset(produce, 3300)).toBe(t0 + 5.5 * MIN);
    // Next message to read is 3000 (written when the watermark passed 3001): about 5 minutes behind at t0+10 min.
    const secs = lagSecondsAt(produce, 3000, t0 + 10 * MIN, null)!;
    expect(secs).toBeGreaterThan(299);
    expect(secs).toBeLessThan(300.2);
    expect(lagSecondsAt(produce, 6000, t0 + 10 * MIN, null)).toBe(0);
    // Further behind than the timeline: extrapolated at the produce rate (10/s): 1000 messages = 100 s more.
    expect(lagSecondsAt(produce, -1000, t0 + 10 * MIN, 10)).toBeCloseTo(600 + 100, 0);
  });

  it('builds group lag from offsets, with rates, drain time and trend', () => {
    const rows: BacklogRow[] = [];
    for (let i = 0; i <= 10; i++) {
      const at = t0 + i * MIN;
      for (const partition of [0, 1]) {
        // 5 messages per second per partition produced; the consumer reads 6/s and starts 1200 behind.
        rows.push({ system: 'kafka', topic: 'orders', group: '', partition, kind: 'produce', env: 'prod', value: 10_000 + i * 300, at });
        rows.push({ system: 'kafka', topic: 'orders', group: 'payments-svc', partition, kind: 'commit', env: 'prod', value: 10_000 + i * 360 - 1200, at });
      }
    }
    const data = buildBacklog(rows);
    const lag = groupLagAt(data, { system: 'kafka', topic: 'orders', group: 'payments-svc', env: 'prod' }, t0 + 10 * MIN)!;
    expect(lag.basis).toBe('offsets');
    expect(lag.partitions).toHaveLength(2);
    // 13000 produced and 12400 committed per partition.
    expect(lag.lag).toBe(1200);
    expect(lag.produceRate).toBeCloseTo(10, 5);
    expect(lag.consumeRate).toBeCloseTo(12, 5);
    expect(lag.trend).toBe('draining');
    expect(lag.drainSeconds).toBeCloseTo(600, 0);
    // Offset 12400 was produced two minutes earlier.
    expect(lag.lagSeconds).toBeCloseTo(120, 0);
    expect(groupLagAt(data, { system: 'kafka', topic: 'orders', group: 'other', env: 'prod' }, t0 + 10 * MIN)).toBeNull();
  });

  it('measures lag in time at the last snapshot, and keeps aging a group whose offsets stopped', () => {
    // Polled every minute (committed offsets first, then high watermarks): 100 messages per second.
    const produced = (at: number) => 1_000_000 + Math.floor((at - t0) / 10);
    const rows: BacklogRow[] = [];
    const commit = (group: string, value: number, at: number) => rows.push({ system: 'kafka', topic: 'clicks', group, partition: 0, kind: 'commit', env: 'prod', value, at });
    for (let i = 0; i <= 10; i++) {
      const at = t0 + i * MIN;
      rows.push({ system: 'kafka', topic: 'clicks', group: '', partition: 0, kind: 'produce', env: 'prod', value: produced(at + 5), at: at + 5 });
      // Keeps up, 30 to 60 messages behind.
      commit('live', produced(at) - 30 - (i % 4) * 10, at);
      // Stopped committing five minutes in, still polled.
      commit('stuck', produced(Math.min(at, t0 + 5 * MIN)), at);
      // Stopped five minutes in, and nothing reports its offsets since.
      if (i <= 5) commit('gone', produced(at), at);
    }
    const data = buildBacklog(rows);
    const lagOf = (group: string, t: number) => groupLagAt(data, { system: 'kafka', topic: 'clicks', group, env: 'prod' }, t)!;
    const later = t0 + 10 * MIN + 50_000;

    // Half a second behind at the last poll, 50 s ago; the jitter is no trend.
    expect(lagOf('live', later)).toMatchObject({ lag: 50, trend: 'steady' });
    expect(lagOf('live', later).lagSeconds).toBeLessThan(1);
    // When the polls stop for longer than two intervals, the lag ages from then on.
    expect(lagOf('live', t0 + 15 * MIN).lagSeconds).toBeGreaterThan(180);
    expect(lagOf('live', t0 + 15 * MIN).lagSeconds).toBeLessThan(181);
    // Five minutes behind at the last poll.
    expect(lagOf('stuck', later)).toMatchObject({ lag: 30_000, consumeRate: 50, trend: 'growing' });
    expect(lagOf('stuck', later).lagSeconds).toBeCloseTo(300, 0);
    // Five minutes and 50 s behind now, counted as committing nothing since its last offsets.
    const gone = lagOf('gone', later);
    expect(gone).toMatchObject({ lag: 30_000, trend: 'growing' });
    expect(gone.lagSeconds).toBeCloseTo(350, 0);
    expect(gone.consumeRate).toBeCloseTo(30_000 / 650, 3);
  });

  it('counts messages and rates per bucket from offsets', () => {
    const rows: BacklogRow[] = [];
    for (let i = 0; i <= 10; i++) {
      const at = t0 + i * MIN;
      for (const [partition, rate] of [
        [0, 20],
        [1, 10],
      ] as const) {
        rows.push({ system: 'kafka', topic: 'clicks', group: '', partition, kind: 'produce', env: 'prod', value: rate * 60 * i, at });
        // The same cluster reported without an env too: counted once.
        rows.push({ system: 'kafka', topic: 'clicks', group: '', partition, kind: 'produce', env: '', value: rate * 60 * i, at: at + 1000 });
        // A batch job committing every five minutes.
        rows.push({ system: 'kafka', topic: 'clicks', group: 'loader', partition, kind: 'commit', env: 'prod', value: rate * 60 * Math.floor(i / 5) * 5, at });
      }
    }
    const data = buildBacklog(rows);
    const edges = [t0 - MIN, t0 + 5 * MIN, t0 + 10 * MIN];
    expect(offsetCounts(data, 'produce', { system: 'kafka', topic: 'clicks', group: '' }, edges)).toEqual([9000, 9000]);
    expect(offsetCounts(data, 'commit', { system: 'kafka', topic: 'clicks', group: 'loader' }, edges)).toEqual([9000, 9000]);
    expect(offsetCounts(data, 'commit', { system: 'kafka', topic: 'clicks', group: 'nobody' }, edges)).toBeNull();
    // Rates: over a minute of polls, between two polls, just after the last poll (a bucket still filling)
    // and long after the polls stopped; the batch job's commits only in the windows where they land.
    const clicks = { system: 'kafka', topic: 'clicks', group: '' };
    const windows: Array<[number, number]> = [
      [t0 + 2 * MIN, t0 + 3 * MIN],
      [t0 + 2 * MIN + 10_000, t0 + 2 * MIN + 50_000],
      [t0 + 10 * MIN, t0 + 10 * MIN + 20_000],
      [t0 + 40 * MIN, t0 + 41 * MIN],
    ];
    expect(offsetRates(data, 'produce', clicks, windows)).toEqual([30, 30, 30, 0]);
    expect(offsetRates(data, 'commit', { ...clicks, group: 'loader' }, [[t0 + 4 * MIN, t0 + 6 * MIN], [t0 + 6 * MIN, t0 + 7 * MIN]])).toEqual([75, 0]);
  });

  it('reads the newest bucket of a batch consumer over whole minutes, and charts its peak lag', () => {
    // Polled every 10 s (a minute keeps its latest poll, so the newest minute holds 10:25 for now): 30
    // messages per second, committed every five minutes by a batch job.
    const m0 = Math.floor(t0 / MIN) * MIN;
    const rows: BacklogRow[] = [];
    for (let at = m0 + 5_000; at <= m0 + 10 * MIN + 25_000; at += 10_000) {
      rows.push({ system: 'kafka', topic: 'clicks', group: '', partition: 0, kind: 'produce', env: '', value: ((at - m0) * 30) / 1000, at });
      rows.push({ system: 'kafka', topic: 'clicks', group: 'loader', partition: 0, kind: 'commit', env: '', value: 9000 * Math.floor((at - m0) / (5 * MIN)), at });
    }
    const data = buildBacklog(rows);
    const now = m0 + 10 * MIN + 29_000;
    const clicks = { system: 'kafka', topic: 'clicks', group: '' };
    // The last five minutes hold one commit of five minutes of messages.
    expect(offsetRates(data, 'commit', { ...clicks, group: 'loader' }, [[now - 5 * MIN, now]])).toEqual([30]);
    expect(offsetRates(data, 'produce', clicks, [[now - 5 * MIN, now]])).toEqual([30]);
    // Every window peaks at five minutes behind just before a commit, the newest one too.
    const windows: Array<[number, number]> = [
      [m0, m0 + 5 * MIN],
      [m0 + 5 * MIN, m0 + 10 * MIN],
      [now - 5 * MIN, now],
    ];
    const timeline = groupLagTimeline(data, { ...clicks, group: 'loader', env: '' }, windows);
    expect(timeline.map((p) => [p.t, p.lag])).toEqual(windows.map(([, end]) => [end, 8850]));
    for (const p of timeline) expect(p.lagSeconds).toBeCloseTo(295, 0);
  });

  it('keeps one batch per bucket when the polls change phase', () => {
    // Polled at :59 of each minute, then every 10 s from 5:01 (a restarted poller); a batch job commits
    // every five minutes.
    const m0 = Math.floor(t0 / MIN) * MIN;
    const ats = [...Array.from({ length: 5 }, (_, k) => m0 + k * MIN + 59_000), ...Array.from({ length: 35 }, (_, k) => m0 + 5 * MIN + 1_000 + k * 10_000)];
    const data = buildBacklog(ats.map((at) => ({ system: 'kafka', topic: 'clicks', group: 'loader', partition: 0, kind: 'commit', env: '', value: 9000 * Math.floor((at - m0) / (5 * MIN)), at })));
    const now = m0 + 10 * MIN + 42_000;
    // The last whole bucket and the newest one both hold the batch committed between the polls at 4:59 and 9:51.
    const rates = offsetRates(data, 'commit', { system: 'kafka', topic: 'clicks', group: 'loader' }, [
      [m0 + 5 * MIN, m0 + 10 * MIN],
      [now - 5 * MIN, now],
    ])!;
    for (const rate of rates) expect(rate).toBeCloseTo(9000 / 292, 6);
  });

  it('falls back to lag metrics and to queue depth (Little’s law)', () => {
    const at = t0;
    const data = buildBacklog([
      { system: 'kafka', topic: 'payments.completed', group: 'indexer', partition: -1, kind: 'lag', env: '', value: 500, at },
      { system: 'sqs', topic: 'email-jobs', group: '', partition: -1, kind: 'depth', env: '', value: 120, at },
    ]);
    const rates = { produce: new Map([['kafka|payments.completed', 50], ['sqs|email-jobs', 4]]), consume: new Map<string, number>() };
    const kafka = groupLagAt(data, { system: 'kafka', topic: 'payments.completed', group: 'indexer', env: '' }, at + 1000, rates)!;
    expect(kafka).toMatchObject({ basis: 'lag_metric', lag: 500 });
    expect(kafka.lagSeconds).toBeCloseTo(10, 5);
    const sqs = groupLagAt(data, { system: 'sqs', topic: 'email-jobs', group: '', env: '' }, at + 1000, rates)!;
    expect(sqs).toMatchObject({ basis: 'depth', lag: 120 });
    expect(sqs.lagSeconds).toBeCloseTo(30, 5);
    // Stale observations are not used.
    expect(groupLagAt(data, { system: 'sqs', topic: 'email-jobs', group: '', env: '' }, at + 60 * MIN, rates)).toBeNull();
  });
});
