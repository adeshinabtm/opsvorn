import dgram from 'node:dgram';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseStatsd, percentileSuffix, StatsdAggregator } from '../src/telemetry/intake/statsd';
import { StatsdListener } from '../src/telemetry/intake/statsd-listener';
import { statsdConfig } from '../src/telemetry/intake/statsd-config';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));

describe('StatsD parser', () => {
  it('parses metric types, sample rates, tags, multi-values, timestamps, service checks and events', () => {
    const p = parseStatsd(
      [
        'page.views:1|c',
        'api.calls:2|c|@0.5|#env:prod,region:eu-west-1,canary',
        'queue.depth:+3|g',
        'queue.depth:-1|g|#host:web-1',
        'temperature:-5|g|T1700000000',
        'request time:320|ms|@0.1',
        'payload:1:2:3|h',
        'latency:7.5|d|#url:http://x:8080/a',
        'users:alice|s',
        'users:bob|s|c:abc123',
        '',
        'bad line',
        'x:1|q',
        'y:abc|c',
        '_e{5,4}:title|text|#tag',
        '_sc|db.up|2|d:1700000000|h:db-1|#env:prod|m:connection refused|#not:a-tag',
        '_sc|broken|7',
      ].join('\r\n') + '\n\0',
    );
    expect(p.samples).toEqual([
      { name: 'page.views', type: 'c', value: 1, rate: 1, tags: {}, host: null, timestamp: null },
      { name: 'api.calls', type: 'c', value: 2, rate: 0.5, tags: { env: 'prod', region: 'eu-west-1', canary: '' }, host: null, timestamp: null },
      { name: 'queue.depth', type: 'g', value: 3, relative: true, rate: 1, tags: {}, host: null, timestamp: null },
      { name: 'queue.depth', type: 'g', value: -1, relative: true, rate: 1, tags: {}, host: 'web-1', timestamp: null },
      { name: 'temperature', type: 'g', value: -5, rate: 1, tags: {}, host: null, timestamp: 1_700_000_000_000 },
      { name: 'request_time', type: 'ms', value: 320, rate: 0.1, tags: {}, host: null, timestamp: null },
      { name: 'payload', type: 'h', value: 1, rate: 1, tags: {}, host: null, timestamp: null },
      { name: 'payload', type: 'h', value: 2, rate: 1, tags: {}, host: null, timestamp: null },
      { name: 'payload', type: 'h', value: 3, rate: 1, tags: {}, host: null, timestamp: null },
      { name: 'latency', type: 'd', value: 7.5, rate: 1, tags: { url: 'http://x:8080/a' }, host: null, timestamp: null },
      { name: 'users', type: 's', value: 0, member: 'alice', rate: 1, tags: {}, host: null, timestamp: null },
      { name: 'users', type: 's', value: 0, member: 'bob', rate: 1, tags: {}, host: null, timestamp: null },
    ]);
    expect(p.checks).toEqual([{ name: 'db.up', status: 2, tags: { env: 'prod' }, host: 'db-1', timestamp: 1_700_000_000_000 }]);
    expect(p.events).toBe(1);
    expect(p.invalid).toBe(4);
    expect(p.errors).toEqual([
      '"bad line": expected <name>:<value>|<type>',
      'x: unknown metric type "q"',
      'y: invalid value "abc"',
      '"_sc|broken|7": expected _sc|<name>|<status 0-3>',
    ]);
    // DogStatsD treats signed gauge values as absolute.
    expect(parseStatsd('g:-5|g', { relativeGauges: false }).samples[0]!.relative).toBeUndefined();
  });

  it('reads its configuration from the environment', () => {
    expect(statsdConfig({})).toBeNull();
    expect(statsdConfig({ OPSVORN_STATSD_PORT: '99999' })).toBeNull();
    expect(statsdConfig({ OPSVORN_STATSD_PORT: '8125' })).toEqual({ host: '127.0.0.1', port: 8125, flushMs: 10_000, relativeGauges: true, percentiles: [0.5, 0.95] });
    expect(
      statsdConfig({
        OPSVORN_STATSD_PORT: '9125',
        OPSVORN_STATSD_HOST: '0.0.0.0',
        OPSVORN_STATSD_FLUSH_SECONDS: '15',
        OPSVORN_STATSD_RELATIVE_GAUGES: 'false',
        OPSVORN_STATSD_PERCENTILES: '0.99, 0.5, bogus, 2, 0.999',
      }),
    ).toEqual({ host: '0.0.0.0', port: 9125, flushMs: 15_000, relativeGauges: false, percentiles: [0.5, 0.99, 0.999] });
    expect(statsdConfig({ OPSVORN_STATSD_PORT: '8125', OPSVORN_STATSD_PERCENTILES: '' })!.percentiles).toEqual([]);
    expect([0.5, 0.75, 0.95, 0.99, 0.999].map(percentileSuffix)).toEqual(['median', '75percentile', '95percentile', '99percentile', '999percentile']);
  });
});

describe('StatsD aggregator', () => {
  const T0 = 1_700_000_003_000;
  const WINDOW = 1_700_000_000_000;

  it('aggregates one point per series and window', () => {
    const agg = new StatsdAggregator({ flushMs: 10_000 }, T0);
    agg.add(parseStatsd('hits:1|c|#a:1\nhits:2|c|@0.5|#a:1\nhits:5|c|#a:2'), 40, T0);
    agg.add(parseStatsd('depth:10|g\ndepth:+5|g\ndepth:-3|g'), 30, T0);
    agg.add(parseStatsd('rt:100|ms\nrt:200|ms\nrt:300|ms|@0.5\nrt:400|ms'), 0, T0);
    agg.add(parseStatsd('sz:1:2:3:4|d\nu:a|s\nu:b|s\nu:a|s\n_sc|disk|1|#mount:/'), 0, T0);
    agg.add(parseStatsd('stamped:4|c|@0.5|T1699999990\noops'), 10, T0);
    const f = agg.flush(T0 + 7_100);
    expect(f.bytes).toBe(80);
    expect(f.invalid).toBe(1);
    expect(f.dropped).toBe(0);
    const byName = (name: string, tags: Json = {}) => f.records.filter((r) => r.name === name && JSON.stringify(r.tags) === JSON.stringify(tags));
    expect(f.records[0]).toEqual({ name: 'stamped', kind: 'count', timestamp: 1_699_999_990_000, value: 8, tags: {}, host: null });
    expect(byName('hits', { a: '1' })).toEqual([{ name: 'hits', kind: 'count', timestamp: WINDOW, value: 5, tags: { a: '1' }, host: null }]);
    expect(byName('hits', { a: '2' })[0]!.value).toBe(5);
    expect(byName('depth')).toEqual([{ name: 'depth', kind: 'gauge', timestamp: WINDOW, value: 12, tags: {}, host: null }]);
    expect(byName('rt')).toEqual([
      { name: 'rt', kind: 'distribution', timestamp: WINDOW, value: 260, summary: { count: 5, sum: 1300, min: 100, max: 400 }, tags: {}, host: null, unit: 'ms' },
    ]);
    expect(byName('rt.median')[0]).toMatchObject({ kind: 'gauge', value: 250, unit: 'ms' });
    expect(byName('rt.95percentile')[0]!.value).toBeCloseTo(385);
    // Distributions are aggregated server-side: no client-side percentiles.
    expect(byName('sz')[0]).toMatchObject({ kind: 'distribution', summary: { count: 4, sum: 10, min: 1, max: 4 }, unit: null });
    expect(f.records.some((r) => r.name.startsWith('sz.'))).toBe(false);
    expect(byName('u')[0]).toMatchObject({ kind: 'gauge', value: 2 });
    expect(byName('disk.status', { mount: '/' })[0]).toMatchObject({ kind: 'gauge', value: 1, timestamp: WINDOW });

    // Gauges are remembered as the base for relative updates; counters start over.
    agg.add(parseStatsd('depth:+1|g'), 0, T0 + 12_000);
    const next = agg.flush(T0 + 17_000);
    expect(next.records).toEqual([{ name: 'depth', kind: 'gauge', timestamp: WINDOW + 10_000, value: 13, tags: {}, host: null }]);
    expect(agg.flush(T0 + 27_000).records).toEqual([]);
  });

  it('limits distinct series and forgets idle gauges', () => {
    const agg = new StatsdAggregator({ flushMs: 1_000, maxSeries: 2, gaugeTtlMs: 5_000 }, T0);
    agg.add(parseStatsd('a:1|c\nb:1|c\nc:1|c\na:2|c'), 0, T0);
    const f = agg.flush(T0 + 1_000);
    expect(f.records.map((r) => [r.name, r.value])).toEqual([
      ['a', 3],
      ['b', 1],
    ]);
    expect(f.dropped).toBe(1);

    agg.add(parseStatsd('level:5|g'), 0, T0 + 1_000);
    agg.flush(T0 + 2_000);
    agg.flush(T0 + 9_000); // idle for more than gaugeTtlMs → forgotten
    agg.add(parseStatsd('level:+1|g'), 0, T0 + 9_500);
    expect(agg.flush(T0 + 10_000).records[0]!.value).toBe(1);
  });
});

describe('StatsD UDP listener', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => h?.close());
  beforeEach(() => stores.reset());

  it('receives datagrams, stores aggregated points on flush and on stop, and records usage', async () => {
    const listener = new StatsdListener(h.opsvorn.ctx, { host: '127.0.0.1', port: 0, flushMs: 10_000, relativeGauges: true, percentiles: [0.95] });
    await listener.start();
    const port = listener.port!;
    expect(port).toBeGreaterThan(0);
    const client = dgram.createSocket('udp4');
    const send = (msg: string) => new Promise<void>((resolve, reject) => client.send(msg, port, '127.0.0.1', (err) => (err ? reject(err) : resolve())));
    try {
      await send('checkout.orders:1|c|#env:prod,host:web-1\ncheckout.orders:1|c|#env:prod,host:web-1');
      await send('checkout.latency:120|ms|#env:prod\ncheckout.latency:80|ms|#env:prod');
      await send('not a metric');
      await vi.waitFor(() => expect(listener.packets).toBe(3));
      await listener.flush();
      expect(stores.metrics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'checkout.orders', kind: 'count', value: 2, tags: { env: 'prod' }, host: 'web-1' }),
          expect.objectContaining({ name: 'checkout.latency', kind: 'distribution', summary: { count: 2, sum: 200, min: 80, max: 120 }, unit: 'ms' }),
          expect.objectContaining({ name: 'checkout.latency.95percentile', kind: 'gauge', value: 118 }),
        ]),
      );
      expect(stores.metrics).toHaveLength(3);

      await send('queue.depth:7|g');
      await vi.waitFor(() => expect(listener.packets).toBe(4));
      await listener.stop();
      expect(stores.metrics[3]).toMatchObject({ name: 'queue.depth', kind: 'gauge', value: 7 });
      expect(listener.port).toBeNull();
    } finally {
      client.close();
      await listener.stop();
    }

    const sources = await h.api<Json[]>('GET', '/telemetry/sources');
    const statsd = sources.find((s) => s.source === 'statsd');
    expect(statsd).toMatchObject({ signals: ['metrics'], lastDay: 5, rejectedLastDay: 1 });
    expect(statsd!.bytesLastDay).toBeGreaterThan(100);
  });

  it('keeps a window for one more attempt when the store is unavailable', async () => {
    const listener = new StatsdListener(h.opsvorn.ctx, { host: '127.0.0.1', port: 0, flushMs: 10_000, relativeGauges: true, percentiles: [] });
    listener.receive(Buffer.from('jobs.done:3|c'));
    stores.mode = 'throw';
    await listener.flush();
    expect(stores.metrics).toEqual([]);
    stores.mode = 'accept';
    listener.receive(Buffer.from('jobs.done:2|c'));
    await listener.flush();
    expect(stores.metrics.map((m) => m.value)).toEqual([3, 2]);
    await listener.flush();
    expect(stores.calls).toBe(2);
  });
});
