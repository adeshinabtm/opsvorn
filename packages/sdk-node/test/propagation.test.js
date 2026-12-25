'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ids = require('../lib/ids');
const { TraceState, parseOt, serializeOt } = require('../lib/tracestate');
const { extractContext, injectContext, Propagator, fieldsFor, parseTraceparent } = require('../lib/propagation');
const ctxm = require('../lib/context');

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN = '00f067aa0ba902b7';

test('ids are random lowercase hex and never all zeros', () => {
  const traces = new Set();
  for (let i = 0; i < 2000; i++) {
    const t = ids.traceId();
    const s = ids.spanId();
    assert.match(t, /^[0-9a-f]{32}$/);
    assert.match(s, /^[0-9a-f]{16}$/);
    traces.add(t);
  }
  assert.equal(traces.size, 2000);
  assert.equal(ids.isValidTraceId('0'.repeat(32)), false);
  assert.equal(ids.isValidSpanId('0'.repeat(16)), false);
  assert.equal(ids.isValidTraceId(TRACE.toUpperCase()), false);
});

test('Datadog decimal ids convert to and from hex', () => {
  assert.equal(ids.hexToDecimal('ffffffffffffffff'), '18446744073709551615');
  assert.equal(ids.decimalToHex('18446744073709551615', 16), 'ffffffffffffffff');
  assert.equal(ids.decimalToHex('1', 32), '00000000000000000000000000000001');
  assert.equal(ids.decimalToHex('0', 16), undefined);
  assert.equal(ids.decimalToHex('18446744073709551616', 16), undefined);
  assert.equal(ids.decimalToHex('-5', 16), undefined);
  assert.equal(ids.decimalToHex('12ab', 16), undefined);
  for (let i = 0; i < 100; i++) {
    const s = ids.spanId();
    assert.equal(ids.decimalToHex(ids.hexToDecimal(s), 16), s);
  }
});

test('traceparent parsing follows the W3C rules', () => {
  assert.deepEqual(parseTraceparent(`00-${TRACE}-${SPAN}-01`), { traceId: TRACE, spanId: SPAN, flags: 1 });
  assert.deepEqual(parseTraceparent(` 00-${TRACE}-${SPAN}-03 `), { traceId: TRACE, spanId: SPAN, flags: 3 });
  assert.equal(parseTraceparent(`ff-${TRACE}-${SPAN}-01`), undefined);
  assert.equal(parseTraceparent(`00-${TRACE}-${SPAN}-01-extra`), undefined);
  assert.deepEqual(parseTraceparent(`01-${TRACE}-${SPAN}-01-future`), { traceId: TRACE, spanId: SPAN, flags: 1 });
  assert.equal(parseTraceparent(`00-${'0'.repeat(32)}-${SPAN}-01`), undefined);
  assert.equal(parseTraceparent(`00-${TRACE}-${'0'.repeat(16)}-01`), undefined);
  assert.equal(parseTraceparent(`00-${TRACE.slice(1)}-${SPAN}-01`), undefined);
  assert.equal(parseTraceparent(''), undefined);
});

test('W3C trace context round trip keeps flags and tracestate', () => {
  const sc = { traceId: TRACE, spanId: SPAN, traceFlags: 3, traceState: TraceState.parse('vendor=x,ot=th:8') };
  const headers = {};
  injectContext(sc, headers, ['tracecontext']);
  assert.deepEqual(headers, { traceparent: `00-${TRACE}-${SPAN}-03`, tracestate: 'vendor=x,ot=th:8' });
  const out = /** @type {any} */ (extractContext(headers));
  assert.equal(out.traceId, TRACE);
  assert.equal(out.spanId, SPAN);
  assert.equal(out.traceFlags, 3);
  assert.equal(out.isRemote, true);
  assert.equal(out.traceState.serialize(), 'vendor=x,ot=th:8');
  assert.deepEqual({ ...out._opsvorn }, { sampled: true, random: true, ddTags: undefined, ddOrigin: undefined });
  // the hidden sampling info is not enumerable (does not leak into JSON or spreads)
  assert.equal(Object.keys(out).includes('_opsvorn'), false);
});

test('extraction reads Node header arrays, fetch Headers and mixed-case keys', () => {
  const fromArray = /** @type {any} */ (extractContext({ traceparent: `00-${TRACE}-${SPAN}-01`, tracestate: ['a=1', 'b=2'] }));
  assert.equal(fromArray.traceState.serialize(), 'a=1,b=2');
  const fromHeaders = /** @type {any} */ (extractContext(new Headers({ traceparent: `00-${TRACE}-${SPAN}-00` })));
  assert.equal(fromHeaders.traceId, TRACE);
  assert.equal(fromHeaders._opsvorn.sampled, false);
  const mixed = /** @type {any} */ (extractContext({ TraceParent: `00-${TRACE}-${SPAN}-01` }));
  assert.equal(mixed.spanId, SPAN);
  assert.equal(extractContext({}), undefined);
  assert.equal(extractContext(undefined), undefined);
  assert.equal(extractContext({ traceparent: 'garbage' }), undefined);
});

test('Datadog round trip keeps the 128-bit trace id through _dd.p.tid', () => {
  const sc = { traceId: TRACE, spanId: SPAN, traceFlags: 1 };
  const headers = {};
  injectContext(sc, headers, ['datadog']);
  assert.deepEqual(headers, {
    'x-datadog-trace-id': BigInt(`0x${TRACE.slice(16)}`).toString(),
    'x-datadog-parent-id': BigInt(`0x${SPAN}`).toString(),
    'x-datadog-sampling-priority': '1',
    'x-datadog-tags': `_dd.p.tid=${TRACE.slice(0, 16)}`,
  });
  const out = /** @type {any} */ (extractContext(headers));
  assert.equal(out.traceId, TRACE);
  assert.equal(out.spanId, SPAN);
  assert.equal(out._opsvorn.sampled, true);
  assert.equal(out._opsvorn.ddTags, undefined);
});

test('Datadog extraction: 64-bit ids, priorities, propagated tags and origin', () => {
  const base = { 'x-datadog-trace-id': '1234', 'x-datadog-parent-id': '5678' };
  const plain = /** @type {any} */ (extractContext(base));
  assert.equal(plain.traceId, `${'0'.repeat(16)}${(1234).toString(16).padStart(16, '0')}`);
  assert.equal(plain.spanId, (5678).toString(16).padStart(16, '0'));
  assert.equal(plain._opsvorn.sampled, undefined, 'no priority = no upstream decision');
  assert.equal(plain.traceFlags, 0);

  assert.equal(/** @type {any} */ (extractContext({ ...base, 'x-datadog-sampling-priority': '2' }))._opsvorn.sampled, true);
  assert.equal(/** @type {any} */ (extractContext({ ...base, 'x-datadog-sampling-priority': '-1' }))._opsvorn.sampled, false);
  assert.equal(/** @type {any} */ (extractContext({ ...base, 'x-datadog-sampling-priority': '0' }))._opsvorn.sampled, false);

  const tagged = /** @type {any} */ (
    extractContext({ ...base, 'x-datadog-sampling-priority': '1', 'x-datadog-tags': '_dd.p.dm=-4,_dd.p.tid=bad,other=x,_dd.p.usr=abc', 'x-datadog-origin': 'synthetics' })
  );
  assert.equal(tagged.traceId.slice(0, 16), '0'.repeat(16), 'an invalid _dd.p.tid is ignored');
  assert.equal(tagged._opsvorn.ddTags, '_dd.p.dm=-4,_dd.p.usr=abc');
  assert.equal(tagged._opsvorn.ddOrigin, 'synthetics');

  // Re-injection forwards the propagated tags and origin.
  const headers = {};
  injectContext(tagged, headers, ['datadog']);
  assert.equal(headers['x-datadog-tags'], '_dd.p.dm=-4,_dd.p.usr=abc');
  assert.equal(headers['x-datadog-origin'], 'synthetics');
  assert.equal(headers['x-datadog-trace-id'], '1234');

  assert.equal(extractContext({ 'x-datadog-trace-id': '0', 'x-datadog-parent-id': '1' }), undefined);
  assert.equal(extractContext({ 'x-datadog-trace-id': '1' }), undefined);
});

test('W3C wins over Datadog; Datadog tags are kept only for the same trace', () => {
  const low = BigInt(`0x${TRACE.slice(16)}`).toString();
  const same = /** @type {any} */ (
    extractContext({ traceparent: `00-${TRACE}-${SPAN}-01`, 'x-datadog-trace-id': low, 'x-datadog-parent-id': '99', 'x-datadog-tags': '_dd.p.dm=-1', 'x-datadog-origin': 'rum' })
  );
  assert.equal(same.spanId, SPAN);
  assert.equal(same._opsvorn.ddTags, '_dd.p.dm=-1');
  assert.equal(same._opsvorn.ddOrigin, 'rum');
  const other = /** @type {any} */ (extractContext({ traceparent: `00-${TRACE}-${SPAN}-01`, 'x-datadog-trace-id': '42', 'x-datadog-parent-id': '99', 'x-datadog-tags': '_dd.p.dm=-1' }));
  assert.equal(other.traceId, TRACE);
  assert.equal(other._opsvorn.ddTags, undefined);
});

test('Datadog injection is skipped when the low 64 bits are zero', () => {
  const headers = {};
  injectContext({ traceId: `${TRACE.slice(0, 16)}${'0'.repeat(16)}`, spanId: SPAN, traceFlags: 1 }, headers, ['datadog', 'b3']);
  assert.deepEqual(Object.keys(headers), ['b3']);
});

test('B3 single header round trip, 64-bit ids and debug sampling', () => {
  const headers = {};
  injectContext({ traceId: TRACE, spanId: SPAN, traceFlags: 0 }, headers, ['b3']);
  assert.deepEqual(headers, { b3: `${TRACE}-${SPAN}-0` });
  const out = /** @type {any} */ (extractContext(headers));
  assert.equal(out.traceId, TRACE);
  assert.equal(out._opsvorn.sampled, false);

  const short = /** @type {any} */ (extractContext({ b3: `a3ce929d0e0e4736-${SPAN}-d` }));
  assert.equal(short.traceId, `${'0'.repeat(16)}a3ce929d0e0e4736`);
  assert.equal(short._opsvorn.sampled, true);
  const undecided = /** @type {any} */ (extractContext({ b3: `${TRACE}-${SPAN}` }));
  assert.equal(undecided._opsvorn.sampled, undefined);
  assert.equal(extractContext({ b3: '0' }), undefined);
});

test('B3 multi header round trip and the debug flag', () => {
  const headers = {};
  injectContext({ traceId: TRACE, spanId: SPAN, traceFlags: 1 }, headers, ['b3multi']);
  assert.deepEqual(headers, { 'x-b3-traceid': TRACE, 'x-b3-spanid': SPAN, 'x-b3-sampled': '1' });
  const out = /** @type {any} */ (extractContext(headers));
  assert.equal(out.traceId, TRACE);
  assert.equal(out._opsvorn.sampled, true);
  const debugFlag = /** @type {any} */ (extractContext({ 'x-b3-traceid': TRACE, 'x-b3-spanid': SPAN, 'x-b3-flags': '1', 'x-b3-sampled': '0' }));
  assert.equal(debugFlag._opsvorn.sampled, true);
});

test('every style at once, in order, and invalid contexts are not injected', () => {
  const headers = {};
  injectContext({ traceId: TRACE, spanId: SPAN, traceFlags: 1 }, headers, ['tracecontext', 'datadog', 'b3', 'b3multi']);
  assert.deepEqual(Object.keys(headers), [
    'traceparent',
    'x-datadog-trace-id',
    'x-datadog-parent-id',
    'x-datadog-sampling-priority',
    'x-datadog-tags',
    'b3',
    'x-b3-traceid',
    'x-b3-spanid',
    'x-b3-sampled',
  ]);
  const none = {};
  injectContext({ traceId: '0'.repeat(32), spanId: SPAN, traceFlags: 1 }, none, ['tracecontext']);
  injectContext(undefined, none, ['tracecontext']);
  assert.deepEqual(none, {});
});

test('OpenTelemetry-compatible propagator', () => {
  const p = new Propagator(['tracecontext', 'b3']);
  assert.deepEqual(p.fields(), ['traceparent', 'tracestate', 'b3']);
  assert.deepEqual(fieldsFor(['datadog']), ['x-datadog-trace-id', 'x-datadog-parent-id', 'x-datadog-sampling-priority', 'x-datadog-tags', 'x-datadog-origin']);
  const ctx = p.extract(ctxm.ROOT, { traceparent: `00-${TRACE}-${SPAN}-01` }, undefined);
  const span = ctxm.getSpan(ctx);
  assert.equal(span.spanContext().traceId, TRACE);
  assert.equal(span.isRecording(), false);
  const carrier = {};
  p.inject(ctx, carrier, undefined);
  assert.equal(carrier.traceparent, `00-${TRACE}-${SPAN}-01`);
  assert.equal(carrier.b3, `${TRACE}-${SPAN}-1`);
  // nothing to extract: the context is returned unchanged
  assert.equal(p.extract(ctxm.ROOT, {}, undefined), ctxm.ROOT);
  // suppressed contexts (the exporter's own requests) are never injected
  const suppressed = {};
  p.inject(ctxm.suppressed(ctx), suppressed, undefined);
  assert.deepEqual(suppressed, {});
});

test('tracestate parsing, mutation and the ot member', () => {
  const ts = TraceState.parse('a=1, b=2,bad key=3,a=dup,c=,d=x=y,vendor@tenant=v');
  // invalid keys, duplicates, empty values and values containing "=" are dropped
  assert.equal(ts.serialize(), 'a=1,b=2,vendor@tenant=v');
  const moved = ts.set('b', '9');
  assert.equal(moved.serialize(), 'b=9,a=1,vendor@tenant=v');
  assert.equal(ts.serialize(), 'a=1,b=2,vendor@tenant=v', 'set returns a copy');
  assert.equal(moved.unset('a').serialize(), 'b=9,vendor@tenant=v');
  assert.equal(ts.set('Bad', 'x'), ts);
  const many = TraceState.parse(Array.from({ length: 40 }, (_, i) => `k${i}=v`).join(','));
  assert.equal(many.serialize().split(',').length, 32);

  assert.deepEqual(parseOt('th:8;rv:0123456789abcd;x:y'), { th: '8', rv: '0123456789abcd', rest: ['x:y'] });
  assert.deepEqual(parseOt('th:ZZ'), { rest: ['th:ZZ'] });
  assert.equal(serializeOt({ th: 'c', rest: ['x:y'] }), 'th:c;x:y');
});
