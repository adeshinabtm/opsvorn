'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Sampler, thresholdFor, thHex, rateFromTh, rateOfThreshold, keepTrace, parseStrategy, TWO56 } = require('../lib/sampler');
const { TracerCore, MAX_TRACE_SPANS, MAX_BUFFERED } = require('../lib/tracer');
const { TraceState } = require('../lib/tracestate');
const ids = require('../lib/ids');

/** A trace id whose low 56 bits (the W3C randomness) are `r`. */
function traceWithRandomness(r) {
  return `${'ab'.repeat(9)}${r.toString(16).padStart(14, '0')}`;
}

function setup(rate = 1) {
  const batches = [];
  const sampler = new Sampler(rate);
  const core = new TracerCore(sampler, { addSpans: (spans) => batches.push([...spans]) });
  const exported = () => batches.flat();
  return { core, sampler, batches, exported };
}

test('thresholds and the tracestate th encoding', () => {
  assert.equal(thresholdFor(1), 0n);
  assert.equal(thresholdFor(0), TWO56);
  assert.equal(thresholdFor(Number.NaN), TWO56);
  assert.equal(thresholdFor(0.5), 2n ** 55n);
  assert.equal(thHex(thresholdFor(0.5)), '8');
  assert.equal(thHex(thresholdFor(0.25)), 'c');
  assert.equal(thHex(thresholdFor(1)), '0');
  assert.equal(rateFromTh('8'), 0.5);
  assert.equal(rateFromTh('c'), 0.25);
  assert.equal(rateFromTh('0'), 1);
  assert.equal(rateFromTh('xyz'), undefined);
  assert.equal(rateFromTh('123456789abcdef'), undefined);
  for (const p of [0.9, 0.5, 0.1, 0.01, 0.001, 1 / 3]) {
    const t = thresholdFor(p);
    assert.ok(Math.abs(rateOfThreshold(t) - p) < 1e-12, `rate of p=${p}`);
    assert.ok(Math.abs(/** @type {number} */ (rateFromTh(thHex(t))) - p) < 1e-12, `th round trip of p=${p}`);
  }
});

test('keepTrace compares the trace id randomness with the threshold', () => {
  const t = thresholdFor(0.5);
  assert.equal(keepTrace(traceWithRandomness(2n ** 55n), t), true);
  assert.equal(keepTrace(traceWithRandomness(2n ** 55n - 1n), t), false);
  assert.equal(keepTrace(traceWithRandomness(0n), 0n), true);
  assert.equal(keepTrace(traceWithRandomness(TWO56 - 1n), TWO56), false);
});

test('consistent probability sampling keeps the requested share, nested across rates', () => {
  const n = 20_000;
  const traces = Array.from({ length: n }, () => ids.traceId());
  const at = (p) => new Set(traces.filter((id) => keepTrace(id, thresholdFor(p))));
  const quarter = at(0.25);
  const tenth = at(0.1);
  assert.ok(Math.abs(quarter.size / n - 0.25) < 0.02, `kept ${quarter.size} of ${n} at 25%`);
  assert.ok(Math.abs(tenth.size / n - 0.1) < 0.015, `kept ${tenth.size} of ${n} at 10%`);
  for (const id of tenth) assert.ok(quarter.has(id), 'a trace kept at 10% is kept at 25%');
});

test('remote strategy parsing (Jaeger format)', () => {
  const s = parseStrategy({
    strategyType: 'PROBABILISTIC',
    probabilisticSampling: { samplingRate: 0.5 },
    operationSampling: {
      defaultSamplingProbability: 0.2,
      perOperationStrategies: [
        { operation: 'GET /health', probabilisticSampling: { samplingRate: 0 } },
        { operation: 'POST /checkout', probabilisticSampling: { samplingRate: 1 } },
        { operation: 'bad', probabilisticSampling: { samplingRate: 7 } },
        null,
      ],
    },
  });
  assert.ok(s);
  assert.equal(s.probability, 0.5);
  assert.equal(s.defaultProbability, 0.2);
  assert.deepEqual([...s.operations], [
    ['GET /health', 0],
    ['POST /checkout', 1],
  ]);
  assert.equal(parseStrategy({ strategyType: 'RATE_LIMITING', rateLimitingSampling: { maxTracesPerSecond: 10 } }), undefined);
  assert.equal(parseStrategy(null), undefined);
  assert.equal(parseStrategy('nope'), undefined);

  const sampler = new Sampler(0.7);
  assert.equal(sampler.rateFor('GET /health'), 0.7);
  sampler.setRemote(s);
  assert.equal(sampler.rateFor('GET /health'), 0);
  assert.equal(sampler.rateFor('POST /checkout'), 1);
  assert.equal(sampler.rateFor('GET /other'), 0.2);
  sampler.setRemote(parseStrategy({ probabilisticSampling: { samplingRate: 0.3 } }));
  assert.equal(sampler.rateFor('GET /other'), 0.3);
  sampler.setRemote(undefined);
  assert.equal(sampler.rateFor('GET /other'), 0.7);
});

test('the fleet remote configuration rate replaces the local rate, below the server rules', () => {
  const sampler = new Sampler(0.7);
  sampler.setFleetRate(0.25);
  assert.equal(sampler.rateFor('GET /other'), 0.25);
  sampler.setFleetRate(0);
  assert.equal(sampler.rateFor('GET /other'), 0);
  sampler.setRemote(parseStrategy({ operationSampling: { perOperationStrategies: [{ operation: 'POST /checkout', probabilisticSampling: { samplingRate: 1 } }] } }));
  assert.equal(sampler.rateFor('POST /checkout'), 1);
  assert.equal(sampler.rateFor('GET /other'), 0);
  sampler.setRemote(undefined);
  sampler.setFleetRate(undefined);
  assert.equal(sampler.rateFor('GET /other'), 0.7);
});

test('spans are buffered until the local root ends, then exported together', () => {
  const { core, batches } = setup(1);
  const root = core.startSpan('GET /orders', { kind: 1 });
  const child = core.startSpan('db.query', { parent: root, kind: 2 });
  const grandchild = core.startSpan('dns', { parent: child });
  grandchild.end();
  child.end();
  assert.equal(batches.length, 0, 'nothing exported before the root ends');
  root.end();
  assert.equal(batches.length, 1);
  assert.deepEqual(
    batches[0].map((s) => s.name),
    ['dns', 'db.query', 'GET /orders'],
  );
  for (const s of batches[0]) {
    assert.equal(s.rate, 1);
    assert.equal(s.spanContext().traceId, root.spanContext().traceId);
  }
  assert.equal(child.parentSpanId, root.spanContext().spanId);
  assert.equal(grandchild.parentSpanId, child.spanContext().spanId);
  assert.equal(root.spanContext().traceFlags, 3, 'sampled + W3C random flag');
  core.stop();
});

test('dropped traces export nothing, errored traces are always kept with rate 1', () => {
  const { core, exported } = setup(0);
  const root = core.startSpan('GET /fine');
  core.startSpan('child', { parent: root }).end();
  root.end();
  assert.equal(exported().length, 0);
  assert.equal(core.sampledOut, 2);
  assert.equal(root.spanContext().traceFlags & 1, 0);

  const failing = core.startSpan('GET /broken');
  const db = core.startSpan('db.query', { parent: failing });
  db.fail(new Error('connection reset'));
  db.end();
  failing.end();
  const spans = exported();
  assert.deepEqual(
    spans.map((s) => [s.name, s.rate]),
    [
      ['db.query', 1],
      ['GET /broken', 1],
    ],
  );
  // an exception event alone (without an ERROR status) also keeps the trace
  const handled = core.startSpan('GET /handled');
  handled.recordException(new Error('retried'));
  handled.end();
  assert.equal(exported().at(-1).name, 'GET /handled');
  core.stop();
});

test('consistent sampling at 50% exports the rate and propagates ot=th', () => {
  const { core, exported } = setup(0.5);
  let kept = 0;
  for (let i = 0; i < 400; i++) {
    const root = core.startSpan(`op ${i}`);
    const sc = root.spanContext();
    const keep = keepTrace(sc.traceId, thresholdFor(0.5));
    assert.equal(sc.traceFlags & 1, keep ? 1 : 0);
    const ts = sc.traceState.serialize();
    assert.equal(ts, keep ? 'ot=th:8' : '');
    root.end();
    if (keep) kept++;
  }
  assert.equal(exported().length, kept);
  assert.ok(kept > 120 && kept < 280, `kept ${kept} of 400`);
  for (const s of exported()) assert.equal(s.rate, 0.5);
  core.stop();
});

test('decisions are inherited from the parent, including its rate', () => {
  const { core, exported } = setup(0);
  const traceId = ids.traceId();
  // sampled upstream at 25% (ot=th:c): kept here although the local rate is 0
  const fromUpstream = core.startSpan('consume', { parent: { traceId, spanId: ids.spanId(), traceFlags: 1, traceState: TraceState.parse('ot=th:c,dd=s:1') } });
  assert.equal(fromUpstream.spanContext().traceState.serialize(), 'ot=th:c,dd=s:1', 'tracestate is forwarded unchanged');
  fromUpstream.end();
  assert.equal(exported().length, 1);
  assert.equal(exported()[0].rate, 0.25);
  assert.equal(exported()[0].parentSpanId.length, 16);

  // not sampled upstream: dropped unless it fails
  const rejected = new TracerCore(new Sampler(1), { addSpans: () => assert.fail('must not export') });
  rejected.startSpan('consume', { parent: { traceId, spanId: ids.spanId(), traceFlags: 0 } }).end();
  rejected.stop();

  const { core: c2, exported: e2 } = setup(1);
  const failed = c2.startSpan('consume', { parent: { traceId, spanId: ids.spanId(), traceFlags: 0 } });
  failed.fail(new Error('boom'));
  failed.end();
  assert.equal(e2().length, 1);
  assert.equal(e2()[0].rate, 1);
  core.stop();
  c2.stop();
});

test('the decision waits for the final root name (per-operation rules)', () => {
  const { core, sampler, exported } = setup(1);
  sampler.setRemote({ probability: undefined, defaultProbability: 0, operations: new Map([['GET /orders/:id', 1]]) });
  const a = core.startSpan('GET');
  a.updateName('GET /orders/:id');
  a.end();
  const b = core.startSpan('GET');
  b.updateName('GET /health');
  b.end();
  assert.deepEqual(
    exported().map((s) => s.name),
    ['GET /orders/:id'],
  );
  core.stop();
});

test('spans ending after the root are exported on their own with the trace decision', () => {
  const { core, batches } = setup(1);
  const root = core.startSpan('GET /stream');
  const late = core.startSpan('background', { parent: root });
  root.end();
  assert.equal(batches.length, 1);
  late.end();
  assert.equal(batches.length, 2);
  assert.equal(batches[1][0].name, 'background');
  assert.equal(batches[1][0].rate, 1);

  const dropped = setup(0);
  const r2 = dropped.core.startSpan('GET /stream');
  const late2 = dropped.core.startSpan('background', { parent: r2 });
  const late3 = dropped.core.startSpan('background', { parent: r2 });
  r2.end();
  late2.end();
  late3.fail(new Error('late failure'));
  late3.end();
  assert.deepEqual(
    dropped.exported().map((s) => [s.name, s.rate]),
    [['background', 1]],
  );
  core.stop();
  dropped.core.stop();
});

test('huge traces flush every MAX_TRACE_SPANS spans; a full buffer resolves the oldest traces', () => {
  const { core, batches } = setup(1);
  const root = core.startSpan('batch job');
  for (let i = 0; i < MAX_TRACE_SPANS; i++) core.startSpan(`item ${i}`, { parent: root }).end();
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, MAX_TRACE_SPANS);
  core.startSpan('after', { parent: root }).end();
  assert.equal(batches.length, 2, 'the trace is resolved; later spans go out directly');
  root.end();
  assert.equal(batches.length, 3);
  core.stop();

  const big = setup(1);
  const roots = Array.from({ length: 5 }, (_, i) => big.core.startSpan(`job ${i}`));
  for (const r of roots) for (let i = 0; i < MAX_TRACE_SPANS - 1; i++) big.core.startSpan('step', { parent: r }).end();
  // 5 * 999 buffered spans > MAX_BUFFERED: the oldest traces were resolved early
  assert.ok(5 * (MAX_TRACE_SPANS - 1) > MAX_BUFFERED);
  assert.ok(big.batches.length >= 1);
  assert.equal(big.batches[0][0].spanContext().traceId, roots[0].spanContext().traceId);
  assert.ok(big.core.buffered <= MAX_BUFFERED);
  big.core.stop();
});

test('resolveAll exports pending traces (shutdown and crashes)', () => {
  const { core, exported } = setup(1);
  const root = core.startSpan('GET /slow');
  core.startSpan('db.query', { parent: root }).end();
  assert.equal(exported().length, 0);
  core.resolveAll();
  assert.deepEqual(
    exported().map((s) => s.name),
    ['db.query'],
  );
  assert.equal(core.pending.size, 0);
  root.end();
  assert.deepEqual(
    exported().map((s) => s.name),
    ['db.query', 'GET /slow'],
  );
  core.stop();
});

test('a failing sink never breaks the application', () => {
  const core = new TracerCore(new Sampler(1), {
    addSpans() {
      throw new Error('sink failure');
    },
  });
  const span = core.startSpan('op');
  assert.doesNotThrow(() => span.end());
  assert.doesNotThrow(() => span.end());
  core.stop();
});
