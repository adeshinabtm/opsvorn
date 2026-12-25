'use strict';

// The public API, in-process against a fake Opsvorn. http and fetch are not instrumented here so the
// receiver's own requests do not produce spans.

const test = require('node:test');
const assert = require('node:assert/strict');
const { startReceiver, spanTree } = require('./helpers');

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[0-3]$/;

/** @type {Awaited<ReturnType<typeof startReceiver>>} */
let receiver;
/** @type {typeof import('..')} */
let sdk;

test.before(async () => {
  receiver = await startReceiver();
  sdk = require('..');
  sdk.init({
    endpoint: receiver.url,
    ingestKey: 'vgi_test_key',
    service: 'api-test',
    env: 'test',
    version: '1.2.3',
    tags: { team: 'payments' },
    instrumentations: '-http,-fetch',
    startupLogs: false,
    remoteSampling: false,
    runtimeMetrics: false,
  });
});

test.after(async () => {
  await sdk.shutdown();
  await receiver.close();
});

/** Spans of the trace containing a span named `name`. */
async function traceOf(name) {
  assert.equal(await sdk.flush(), true);
  const root = await receiver.waitFor(() => receiver.spans().find((s) => s.name === name));
  return receiver.spans().filter((s) => s.traceId === root.traceId);
}

test('init is idempotent and returns the API', () => {
  assert.equal(sdk.init({ service: 'other' }), sdk);
  assert.match(sdk.version, /^\d+\.\d+\.\d+/);
  assert.equal(sdk.version, require('../package.json').version);
});

test('trace() nests spans and ends them when promises settle', async () => {
  const result = await sdk.trace('checkout', { kind: 'server', attributes: { 'cart.items': 3 } }, async (span) => {
    span.setAttribute('customer.tier', 'gold');
    assert.equal(sdk.activeSpan(), span);
    const total = await sdk.trace('price', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 42;
    });
    sdk.trace('sync', () => undefined);
    return total;
  });
  assert.equal(result, 42);
  assert.equal(sdk.activeSpan(), undefined);
  const spans = await traceOf('checkout');
  const tree = spanTree(spans);
  const root = spans.find((s) => s.name === 'checkout');
  const price = spans.find((s) => s.name === 'price');
  assert.equal(root.parentSpanId ?? '', '');
  assert.equal(root.kind, 2, 'OTLP SPAN_KIND_SERVER');
  assert.deepEqual([root.attrs['cart.items'], root.attrs['customer.tier']], [3, 'gold']);
  assert.equal(tree.parent(price), root);
  assert.equal(tree.parent(spans.find((s) => s.name === 'sync')), root);
  assert.ok(Number(BigInt(price.endTimeUnixNano) - BigInt(price.startTimeUnixNano)) >= 15e6, 'the span covers the awaited work');
  assert.ok(BigInt(root.endTimeUnixNano) >= BigInt(price.endTimeUnixNano));
  assert.equal(root.resource['service.name'], 'api-test');
  assert.equal(root.resource['deployment.environment.name'], 'test');
  assert.equal(root.resource['service.version'], '1.2.3');
  assert.equal(root.resource.team, 'payments');
  assert.equal(root.resource['telemetry.sdk.name'], 'opsvorn');
  assert.equal(root.scope, '@opsvorn/sdk-node');
  assert.equal(root.traceState, 'ot=th:0', 'the sampling threshold of a trace started here');
  assert.equal(root.attrs['opsvorn.sample_rate'], 1);
});

test('trace() records thrown and rejected errors and passes them on', async () => {
  const boom = new TypeError('card declined');
  assert.throws(
    () =>
      sdk.trace('sync-fail', () => {
        throw boom;
      }),
    (err) => err === boom,
  );
  await assert.rejects(
    sdk.trace('async-fail', async () => {
      throw new RangeError('out of stock');
    }),
    RangeError,
  );
  const [failed] = await traceOf('sync-fail');
  assert.equal(failed.status.code, 2);
  assert.equal(failed.status.message, 'card declined');
  const event = failed.events.find((e) => e.name === 'exception');
  assert.equal(event.attrs['exception.type'], 'TypeError');
  assert.equal(event.attrs['exception.message'], 'card declined');
  assert.match(event.attrs['exception.stacktrace'], /^TypeError: card declined\n {4}at /);
  const frames = JSON.parse(event.attrs['opsvorn.exception.frames']);
  const thrower = frames.at(-1);
  assert.equal(thrower.file, __filename);
  assert.equal(thrower.in_app, true);
  assert.match(thrower.context_line, /new TypeError\('card declined'\)/, 'V8 captures the stack where the error is created');
  const [rejected] = await traceOf('async-fail');
  assert.equal(rejected.status.code, 2);
  assert.equal(rejected.events[0].attrs['exception.type'], 'RangeError');
});

test('trace() supports the callback style and leaves other thenables alone', async () => {
  await new Promise((resolve) => {
    sdk.trace('callback-ok', (span, done) => {
      setTimeout(() => {
        done();
        resolve(undefined);
      }, 10);
    });
  });
  await new Promise((resolve) => {
    sdk.trace('callback-fail', (span, done) => {
      setImmediate(() => {
        done(new Error('upstream timeout'));
        resolve(undefined);
      });
    });
  });
  let ran = false;
  const thenable = { then: () => (ran = true) };
  assert.equal(
    sdk.trace('query-builder', () => thenable),
    thenable,
  );
  assert.equal(ran, false, 'then() of a non-native promise is not called');
  const [ok] = await traceOf('callback-ok');
  assert.equal(ok.status?.code ?? 0, 0);
  assert.ok(Number(BigInt(ok.endTimeUnixNano) - BigInt(ok.startTimeUnixNano)) >= 5e6);
  const [failed] = await traceOf('callback-fail');
  assert.equal(failed.status.code, 2);
  assert.equal(failed.status.message, 'upstream timeout');
  await traceOf('query-builder');
});

test('startSpan, withSpan, activeSpan and root spans', async () => {
  const outer = sdk.startSpan('job', { kind: 'consumer', attributes: { queue: 'emails' } });
  assert.equal(sdk.activeSpan(), undefined, 'startSpan does not activate the span');
  const child = sdk.withSpan(outer, (a, b) => {
    assert.equal(sdk.activeSpan(), outer);
    assert.deepEqual([a, b], [1, 2]);
    const inner = sdk.startSpan('render');
    sdk.withSpan(undefined, () => assert.equal(sdk.activeSpan(), undefined));
    const detached = sdk.startSpan('cron-tick', { root: true });
    detached.end();
    return inner;
  }, 1, 2);
  child.end();
  outer.end();
  const spans = await traceOf('job');
  const job = spans.find((s) => s.name === 'job');
  assert.equal(job.kind, 5, 'OTLP SPAN_KIND_CONSUMER');
  assert.equal(spans.find((s) => s.name === 'render').parentSpanId, job.spanId);
  const [tick] = await traceOf('cron-tick');
  assert.notEqual(tick.traceId, job.traceId);
  assert.equal(tick.parentSpanId ?? '', '');
});

test('inject writes W3C and Datadog headers; extract continues a remote trace', async () => {
  /** @type {Record<string, string>} */
  let headers = {};
  /** @type {Map<string, string>} */
  const map = new Map();
  const fetchHeaders = new Headers();
  let ids;
  sdk.trace('client-call', (span) => {
    ids = span.spanContext();
    headers = sdk.inject({});
    sdk.inject(map);
    sdk.inject(fetchHeaders);
  });
  const m = TRACEPARENT.exec(headers.traceparent);
  assert.ok(m, headers.traceparent);
  assert.deepEqual([m[1], m[2]], [ids.traceId, ids.spanId]);
  assert.equal(headers['x-datadog-trace-id'], BigInt(`0x${ids.traceId.slice(16)}`).toString());
  assert.equal(headers['x-datadog-parent-id'], BigInt(`0x${ids.spanId}`).toString());
  assert.equal(headers['x-datadog-sampling-priority'], '1');
  assert.match(headers['x-datadog-tags'], new RegExp(`_dd\\.p\\.tid=${ids.traceId.slice(0, 16)}`));
  assert.equal(map.get('traceparent'), headers.traceparent);
  assert.equal(fetchHeaders.get('traceparent'), headers.traceparent);
  assert.deepEqual(sdk.inject({}), {}, 'nothing to inject without an active span');

  const remote = sdk.extract({ traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', tracestate: 'vendor=abc' });
  assert.equal(remote.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(remote.isRemote, true);
  const server = sdk.startSpan('handle', { kind: 'server', parent: remote });
  server.end();
  const [handled] = await traceOf('handle');
  assert.equal(handled.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(handled.parentSpanId, '00f067aa0ba902b7');
  assert.match(handled.traceState, /vendor=abc/);

  const dd = sdk.extract({ 'X-Datadog-Trace-Id': '1234567890', 'X-Datadog-Parent-Id': '987654321', 'X-Datadog-Sampling-Priority': '1' });
  assert.equal(dd.traceId, (1234567890).toString(16).padStart(32, '0'));
  assert.equal(sdk.extract({ traceparent: 'garbage' }), undefined);
  assert.equal(sdk.extract(undefined), undefined);
});

test('recordException marks the active span or creates a span of its own', async () => {
  sdk.trace('order', () => {
    sdk.recordException(new Error('coupon expired'), { 'coupon.code': 'SPRING' });
  });
  const [order] = await traceOf('order');
  assert.equal(order.status.code, 2);
  assert.equal(order.attrs['coupon.code'], 'SPRING');
  assert.equal(order.events[0].attrs['exception.message'], 'coupon expired');

  const err = Object.assign(new Error('ECONNREFUSED 10.0.0.7:5432'), { code: 'ECONNREFUSED' });
  sdk.recordException(err, { component: 'billing' });
  const own = (await traceOf('exception')).find((s) => s.attrs.component === 'billing');
  assert.ok(own);
  assert.equal(own.status.code, 2);
  assert.equal(own.events[0].attrs['exception.code'], 'ECONNREFUSED');
});

test('OpenTelemetry API spans join Opsvorn traces', async () => {
  const otel = require('@opentelemetry/api');
  const tracer = otel.trace.getTracer('billing-lib', '2.0.0');
  sdk.trace('otel-parent', () => {
    tracer.startActiveSpan('otel-child', { kind: otel.SpanKind.CLIENT, attributes: { 'rpc.system': 'grpc' } }, (span) => {
      assert.equal(sdk.activeSpan(), span);
      assert.equal(otel.trace.getActiveSpan(), span);
      const carrier = {};
      otel.propagation.inject(otel.context.active(), carrier);
      assert.ok(TRACEPARENT.test(carrier.traceparent));
      assert.equal(carrier.traceparent.split('-')[2], span.spanContext().spanId);
      span.setStatus({ code: otel.SpanStatusCode.OK });
      span.end();
    });
  });
  const spans = await traceOf('otel-parent');
  const child = spans.find((s) => s.name === 'otel-child');
  assert.equal(child.parentSpanId, spans.find((s) => s.name === 'otel-parent').spanId);
  assert.equal(child.scope, 'billing-lib');
  assert.equal(child.kind, 3);
  assert.equal(child.attrs['rpc.system'], 'grpc');

  const own = sdk.getTracer('my-lib', '0.1.0');
  own.startActiveSpan('via-get-tracer', (span) => span.end());
  const [viaTracer] = await traceOf('via-get-tracer');
  assert.equal(viaTracer.scope, 'my-lib');
});

test('custom metrics and the SDK self-metrics are exported on flush', async () => {
  sdk.metrics.increment('checkout.completed', 1, { payment: 'card' });
  sdk.metrics.increment('checkout.completed', 2, ['payment:card']);
  sdk.metrics.gauge('cart.size', 4);
  sdk.metrics.timing('checkout.duration', 120, { payment: 'card' });
  assert.equal(await sdk.flush(), true);
  const metrics = await receiver.waitFor(() => {
    const found = receiver.metrics();
    return found.some((m) => m.name === 'checkout.completed') && found.some((m) => m.name === 'opsvorn.sdk.spans.exported') ? found : undefined;
  });
  const completed = metrics.find((m) => m.name === 'checkout.completed');
  assert.equal(completed.type, 'sum');
  assert.equal(completed.data.isMonotonic, true);
  assert.equal(completed.points[0].asDouble, 3);
  assert.deepEqual(completed.points[0].attrs, { payment: 'card' });
  assert.equal(completed.scope, '@opsvorn/sdk-node');
  assert.equal(completed.resource['service.name'], 'api-test');
  assert.equal(metrics.find((m) => m.name === 'checkout.duration').type, 'exponentialHistogram');
  const exported = metrics.filter((m) => m.name === 'opsvorn.sdk.spans.exported').reduce((n, m) => n + m.points[0].asDouble, 0);
  assert.ok(exported > 0, 'spans exported so far are counted');
  for (const r of receiver.requests) assert.equal(r.headers.authorization, 'Bearer vgi_test_key');
});

test('after shutdown the API is a no-op', async () => {
  await sdk.shutdown();
  assert.equal(sdk.shutdown(), sdk.shutdown(), 'shutdown is idempotent');
  const before = receiver.requests.length;
  assert.equal(
    sdk.trace('late', (span) => {
      assert.equal(span.isRecording(), false);
      return 7;
    }),
    7,
  );
  assert.equal(sdk.startSpan('late').isRecording(), false);
  sdk.metrics.increment('late');
  sdk.recordException(new Error('late'));
  assert.equal(await sdk.flush(), true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(receiver.requests.length, before);
});
