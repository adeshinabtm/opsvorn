'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { ExpHistogram, Aggregator, createMetricsApi, normalizeTags, bucketIndex, MAX_BUCKETS } = require('../lib/metrics');
const { RuntimeMetrics } = require('../lib/runtime-metrics');
const { attrs } = require('./helpers');

/** Bucket upper bound for an index at a scale. */
const upper = (i, scale) => 2 ** ((i + 1) * 2 ** -scale);
const lower = (i, scale) => 2 ** (i * 2 ** -scale);

test('bucket index follows the OTLP (base^i, base^(i+1)] convention', () => {
  assert.equal(bucketIndex(1, 0), -1);
  assert.equal(bucketIndex(2, 0), 0);
  assert.equal(bucketIndex(3, 0), 1);
  assert.equal(bucketIndex(4, 0), 1);
  assert.equal(bucketIndex(1024, 3), 79);
  for (const v of [0.001, 0.5, 1, 1.5, 7, 100, 12345.678, 1e9]) {
    for (const scale of [-2, 0, 3, 8, 20]) {
      const i = bucketIndex(v, scale);
      assert.ok(lower(i, scale) < v * (1 + 1e-12) && v <= upper(i, scale) * (1 + 1e-12), `${v} at scale ${scale} -> ${i}`);
    }
  }
});

test('exponential histogram downscales to fit 160 buckets', () => {
  const h = new ExpHistogram();
  h.record(1);
  assert.equal(h.scale, 20);
  h.record(1000);
  assert.equal(h.scale, 3, 'the OTel reference scale for [1, 1000]');
  for (let v = 1; v <= 1000; v++) h.record(v);
  assert.equal(h.count, 1002);
  assert.equal(h.min, 1);
  assert.equal(h.max, 1000);
  assert.equal(h.sum, 1 + 1000 + 500500);
  const p = h.point({ route: '/a' }, 1000, 2000);
  assert.equal(p.scale, 3);
  assert.ok(p.positive.bucketCounts.length <= MAX_BUCKETS);
  assert.equal(
    p.positive.bucketCounts.reduce((a, c) => a + Number(c), 0),
    1002,
  );
  assert.equal(p.count, '1002');
  assert.equal(p.startTimeUnixNano, '1000000000');
  assert.equal(p.timeUnixNano, '2000000000');
  assert.deepEqual(attrs(p.attributes), { route: '/a' });
  const median = h.quantile(0.5);
  assert.ok(Math.abs(median - 500) / 500 < 0.1, `p50 ${median}`);
  assert.ok(Math.abs(h.quantile(0.99) - 990) / 990 < 0.1);
  assert.equal(h.quantile(1), 1000);

  const wide = new ExpHistogram();
  wide.record(1e-9);
  wide.record(1e12);
  assert.ok(wide.scale < 3 && wide.scale >= -10);
  const wp = wide.point({}, 0, 1);
  assert.ok(wp.positive.bucketCounts.length <= MAX_BUCKETS);
});

test('exponential histogram handles zero, negatives and invalid input', () => {
  const h = new ExpHistogram();
  h.record(0);
  h.record(0, 3);
  h.record(-5);
  h.record(2.5, 2);
  h.record(NaN);
  h.record(Infinity);
  h.record(1, 0);
  h.record(1, -1);
  assert.equal(h.count, 7);
  assert.equal(h.sum, -5 + 5);
  assert.equal(h.min, -5);
  assert.equal(h.max, 2.5);
  const p = h.point({}, 0, 1);
  assert.equal(p.zeroCount, '4');
  assert.deepEqual(
    p.negative.bucketCounts.map(Number).filter(Boolean),
    [1],
  );
  assert.ok(h.quantile(0.1) < 0);
  assert.equal(h.quantile(0.5), 0);
  assert.ok(Number.isNaN(new ExpHistogram().quantile(0.5)));
});

test('tags normalize from objects, DogStatsD arrays and strings', () => {
  assert.deepEqual(normalizeTags({ a: 1, b: true, c: 'x', d: null, e: { nested: 1 }, f: undefined }), { a: '1', b: 'true', c: 'x' });
  assert.deepEqual(normalizeTags(['env:prod', 'region:eu:west', 'canary', ':bad', ' ', 7]), { env: 'prod', region: 'eu:west', canary: 'true' });
  assert.deepEqual(normalizeTags('env:prod, tier:web'), { env: 'prod', tier: 'web' });
  assert.deepEqual(normalizeTags(undefined), {});
});

test('aggregator maps counts, gauges, histograms and sets to OTLP delta metrics', () => {
  const agg = new Aggregator();
  agg.startMs = 1_000;
  agg.count('orders', 2, { region: 'eu' });
  agg.count('orders', 3, ['region:eu']);
  agg.count('orders', -1, { region: 'us' });
  agg.count('orders', NaN, { region: 'eu' });
  agg.gauge('queue.depth', 10, { b: '2', a: '1' });
  agg.gauge('queue.depth', 7, { a: '1', b: '2' });
  agg.histogram('payload', 100, undefined);
  agg.histogram('payload', 300, undefined);
  agg.histogram('latency', 12, undefined, 'ms');
  agg.set('users', 'u1', undefined);
  agg.set('users', 'u2', undefined);
  agg.set('users', 'u1', undefined);
  agg.set('users', null, undefined);
  agg.gauge('', 1, undefined);
  agg.gauge(/** @type {any} */ (42), 1, undefined);
  agg.gauge('x'.repeat(256), 1, undefined);
  const metrics = agg.collect(5_000);
  const byName = Object.fromEntries(metrics.map((m) => [m.name, m]));
  assert.deepEqual(Object.keys(byName).sort(), ['latency', 'orders', 'payload', 'queue.depth', 'users']);

  const orders = byName.orders.sum;
  assert.equal(orders.aggregationTemporality, 1);
  assert.equal(orders.isMonotonic, true);
  assert.deepEqual(
    orders.dataPoints.map((p) => [attrs(p.attributes).region, p.asDouble]).sort(),
    [
      ['eu', 5],
      ['us', -1],
    ],
  );
  assert.equal(orders.dataPoints[0].startTimeUnixNano, '1000000000');
  assert.equal(orders.dataPoints[0].timeUnixNano, '5000000000');

  assert.equal(byName['queue.depth'].gauge.dataPoints.length, 1, 'tag order does not split a series');
  assert.equal(byName['queue.depth'].gauge.dataPoints[0].asDouble, 7);

  const payload = byName.payload.exponentialHistogram;
  assert.equal(payload.aggregationTemporality, 1);
  assert.equal(payload.dataPoints[0].count, '2');
  assert.equal(payload.dataPoints[0].sum, 400);
  assert.equal(byName.payload.unit, undefined);
  assert.equal(byName.latency.unit, 'ms');
  assert.equal(byName.users.gauge.dataPoints[0].asDouble, 2);

  assert.deepEqual(agg.collect(6_000), [], 'collect resets the interval');
  agg.count('orders', 1, undefined);
  assert.equal(agg.collect(7_000)[0].sum.dataPoints[0].startTimeUnixNano, '6000000000');
});

test('aggregator caps the number of series per interval', () => {
  const agg = new Aggregator();
  for (let i = 0; i < 10_050; i++) agg.count('hits', 1, { id: String(i) });
  assert.equal(agg.series.size, 10_000);
  assert.equal(agg.dropped, 50);
  agg.count('hits', 1, { id: '5' });
  assert.equal(agg.dropped, 50, 'existing series still update');
  assert.equal(agg.collect()[0].sum.dataPoints.length, 10_000);
  agg.count('hits', 1, { id: 'new' });
  assert.equal(agg.series.size, 1, 'new series are accepted after a flush');
});

test('metrics API accepts the hot-shots argument order', () => {
  const agg = new Aggregator();
  const api = createMetricsApi(() => agg);
  api.increment('a');
  api.increment('a', 4);
  api.increment('a', { tier: 'web' });
  api.increment('a', 2, ['tier:web']);
  api.increment('a', 3, 0.25, ['tier:web']);
  api.increment('a', 1, 0.5, { tier: 'web' });
  api.decrement('a');
  api.decrement('a', 2, ['tier:web']);
  api.decrement('a', ['tier:web']);
  api.gauge('g', /** @type {any} */ ('42.5'), 1, ['k:v']);
  api.gauge('g2', /** @type {any} */ ('not a number'));
  api.histogram('h', 5);
  api.distribution('h', 15);
  api.timing('t', 25, { op: 'charge' });
  api.timing('t', new Date(Date.now() - 1_000), { op: 'charge' });
  api.set('s', 'u1');
  api.unique('s', 'u2');
  api.set('s', 3);
  const byName = Object.fromEntries(agg.collect().map((m) => [m.name, m]));
  const counts = Object.fromEntries(byName.a.sum.dataPoints.map((p) => [JSON.stringify(attrs(p.attributes)), p.asDouble]));
  assert.deepEqual(counts, { '{}': 4, '{"tier":"web"}': 1 + 2 + 3 + 1 - 2 - 1 });
  assert.equal(byName.g.gauge.dataPoints[0].asDouble, 42.5);
  assert.deepEqual(attrs(byName.g.gauge.dataPoints[0].attributes), { k: 'v' });
  assert.equal(byName.g2, undefined);
  assert.equal(byName.h.exponentialHistogram.dataPoints[0].count, '2');
  assert.equal(byName.t.unit, 'ms');
  const timing = byName.t.exponentialHistogram.dataPoints[0];
  assert.equal(timing.count, '2');
  assert.equal(timing.min, 25);
  assert.ok(timing.max >= 1_000 && timing.max < 1_500, `elapsed since a Date: ${timing.max}`);
  assert.equal(byName.s.gauge.dataPoints[0].asDouble, 3);

  const disabled = createMetricsApi(() => undefined);
  for (const fn of Object.values(disabled)) assert.doesNotThrow(() => fn('x', 1));
});

test('runtime metrics report Datadog-compatible names and units', async (t) => {
  const rt = new RuntimeMetrics();
  t.after(() => rt.stop());
  const server = net.createServer().listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  // The delay monitor's first tick only primes it, so block the loop after a few ticks.
  await new Promise((resolve) => setTimeout(resolve, 40));

  // Busy work: CPU time, a blocked event loop and young-generation garbage collections.
  const until = Date.now() + 120;
  let junk = [];
  while (Date.now() < until) {
    junk.push({ n: Math.random(), s: 'x'.repeat(64) });
    if (junk.length > 50_000) junk = [];
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  const metrics = rt.collect();
  const byName = Object.fromEntries(metrics.map((m) => [m.name, m]));
  const names = Object.keys(byName);
  for (const name of [
    'runtime.node.cpu.user',
    'runtime.node.cpu.system',
    'runtime.node.cpu.total',
    'runtime.node.mem.rss',
    'runtime.node.mem.heap_total',
    'runtime.node.mem.heap_used',
    'runtime.node.mem.external',
    'runtime.node.mem.array_buffers',
    'runtime.node.mem.total',
    'runtime.node.mem.free',
    'runtime.node.heap.total_heap_size',
    'runtime.node.heap.total_heap_size_executable',
    'runtime.node.heap.total_physical_size',
    'runtime.node.heap.total_available_size',
    'runtime.node.heap.used_heap_size',
    'runtime.node.heap.heap_size_limit',
    'runtime.node.heap.malloced_memory',
    'runtime.node.heap.peak_malloced_memory',
    'runtime.node.heap.number_of_native_contexts',
    'runtime.node.heap.number_of_detached_contexts',
    'runtime.node.heap.size.by.space',
    'runtime.node.heap.used_size.by.space',
    'runtime.node.heap.available_size.by.space',
    'runtime.node.heap.physical_size.by.space',
    'runtime.node.process.uptime',
    'runtime.node.event_loop.delay',
    'runtime.node.event_loop.utilization',
    'runtime.node.gc.pause',
    'runtime.node.gc.pause.by.type',
    'runtime.node.process.active_handles',
    'runtime.node.process.active_requests',
    'runtime.node.process.active_resources',
  ]) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
  assert.equal(names.length, 32);
  const one = (name) => byName[name].gauge.dataPoints[0].asDouble;
  assert.ok(one('runtime.node.cpu.total') > 10, `cpu ${one('runtime.node.cpu.total')}%`);
  assert.equal(byName['runtime.node.cpu.total'].unit, '%');
  assert.ok(Math.abs(one('runtime.node.cpu.total') - one('runtime.node.cpu.user') - one('runtime.node.cpu.system')) < 1e-9);
  assert.equal(byName['runtime.node.mem.rss'].unit, 'By');
  assert.ok(one('runtime.node.mem.rss') > 1e6);
  assert.ok(one('runtime.node.heap.used_heap_size') > 0);
  assert.equal(byName['runtime.node.event_loop.utilization'].unit, 'fraction');
  const elu = one('runtime.node.event_loop.utilization');
  assert.ok(elu > 0 && elu <= 1, `utilization ${elu}`);
  const delay = byName['runtime.node.event_loop.delay'];
  assert.equal(delay.unit, 'ns');
  assert.ok(delay.exponentialHistogram.dataPoints[0].max > 50e6, `blocked loop shows up as delay: ${delay.exponentialHistogram.dataPoints[0].max}ns`);
  const gc = byName['runtime.node.gc.pause'].exponentialHistogram.dataPoints[0];
  assert.ok(Number(gc.count) > 0);
  const gcTypes = byName['runtime.node.gc.pause.by.type'].exponentialHistogram.dataPoints.map((p) => attrs(p.attributes).gc_type);
  assert.ok(gcTypes.includes('scavenge'), gcTypes.join());
  const spaces = byName['runtime.node.heap.used_size.by.space'].gauge.dataPoints.map((p) => attrs(p.attributes).heap_space);
  assert.ok(spaces.includes('new_space') && spaces.includes('old_space'), spaces.join());
  assert.ok(one('runtime.node.process.active_handles') >= 1);
  const resources = byName['runtime.node.process.active_resources'].gauge.dataPoints.map((p) => attrs(p.attributes).resource_type);
  assert.ok(resources.includes('TCPServerWrap'), resources.join());

  const next = rt.collect();
  assert.equal(
    next.find((m) => m.name === 'runtime.node.gc.pause'),
    undefined,
    'GC pauses are reported per interval',
  );
});
