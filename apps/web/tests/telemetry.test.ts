import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { abortReadRequests, navigationSignal } from '../src/lib/api';
import { traceLogTags } from '../src/pages/apm/trace/model';
import { LegendTable } from '../src/pages/metrics/Legend';

test('navigation aborts reads but never a pending write', () => {
  const explicit = new AbortController();
  const read = navigationSignal('POST', '/telemetry/query', explicit.signal);
  const write = navigationSignal('POST', '/alerts', explicit.signal);
  assert.equal(write.signal, explicit.signal);
  abortReadRequests();
  assert.equal(read.signal?.aborted, true);
  assert.equal(write.signal?.aborted, false);
  assert.equal(navigationSignal('GET', '/dashboards').signal?.aborted, false);
  explicit.abort();
  assert.equal(write.signal?.aborted, true);
  read.cleanup();
  write.cleanup();
});

test('trace log details render reserved fields and object-shaped API tags without throwing', () => {
  const log = { host: 'node-1', source: 'otel', env: 'review', tags: { service: 'checkout', team: 'payments', empty: '' } };
  assert.deepEqual(traceLogTags(log), ['host:node-1', 'source:otel', 'env:review', 'service:checkout', 'team:payments', 'empty:']);
  assert.deepEqual(traceLogTags({ host: null, source: null, env: null, tags: {} }), []);
});

test('metrics explorer legend headers render without missing React keys', () => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  try {
    const html = renderToStaticMarkup(createElement(LegendTable, {
      series: [],
      colors: new Map(),
      rowName: () => 'a',
      focus: null,
      onFocus: () => {},
    }));
    assert.match(html, /Series/);
    assert.match(html, /avg/);
    assert.deepEqual(errors, []);
  } finally {
    console.error = original;
  }
});
