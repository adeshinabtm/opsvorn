import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChangeEventList } from '@shared/insights';
import type { LogEntry, LogFacetsResponse, LogHistogramResponse, LogSearchResponse } from '@shared/logs';
import { alertMatches, demoSearch, DemoSearchError, isDemoSearch } from '../src/demo/search';
import { AT, corpus } from './fixtures/demo-search';

const params = (entries: Record<string, string | number>) => new URLSearchParams(Object.entries(entries).map(([k, v]) => [k, String(v)]));
const call = (method: string, path: string, body?: unknown) => demoSearch(method, path, body ? JSON.stringify(body) : null, corpus, AT);
const range = { from: AT - 15 * 60_000, to: AT };

test('static demo routes only search surfaces and preserves exact replay for other routes', () => {
  assert.equal(isDemoSearch('GET', '/api/v1/alerts'), true);
  assert.equal(isDemoSearch('POST', '/api/v1/logs/search'), true);
  assert.equal(isDemoSearch('GET', '/api/v1/events'), true);
  assert.equal(isDemoSearch('GET', '/api/v1/logs/pipelines'), false);
  assert.equal(isDemoSearch('POST', '/api/v1/logs/patterns'), false);
  assert.equal(call('GET', '/api/v1/unknown'), null);
});

test('alerts search plain words, field filters, status tabs, pagination and details from all recorded alerts', () => {
  const list = (q: Record<string, string | number>) => call('GET', `/api/v1/alerts?${params(q)}`) as { items: typeof corpus.alerts; total: number };
  assert.deepEqual(list({ q: 'checkout', status: 'all' }).items.map((a) => a.id), [1, 2]);
  assert.deepEqual(list({ q: 'service:checkout', status: 'all' }).items.map((a) => a.id), [1, 2]);
  assert.deepEqual(list({ q: 'service:checkout', status: 'resolved', severity: 'critical' }).items.map((a) => a.id), [2]);
  assert.deepEqual(list({ q: '#2', status: 'all' }).items.map((a) => a.id), [2]);
  assert.equal(list({ status: 'open', limit: 1 }).total, 2);
  assert.equal(list({ status: 'all', limit: 1, offset: 1 }).items[0]?.id, 3);
  assert.equal((call('GET', '/api/v1/alerts/2') as typeof corpus.alerts[number]).summary, 'Checkout request timeout');
  assert.equal(alertMatches(corpus.alerts[0]!, params({ q: 'service:checkout', status: 'open' })), true);
  assert.equal(alertMatches(corpus.alerts[1]!, params({ status: 'open' })), false);
});

test('the static alert corpus searches and paginates all 269 recorded alerts', () => {
  const all = { ...corpus, alerts: Array.from({ length: 269 }, (_, i) => ({ ...corpus.alerts[0]!, id: i + 1, summary: `Checkout alert ${i + 1}` })) };
  const list = (offset: number) => demoSearch('GET', `/api/v1/alerts?${params({ q: 'checkout', status: 'all', limit: 200, offset })}`, null, all, AT) as { items: typeof corpus.alerts; total: number };
  assert.equal(list(0).total, 269);
  assert.equal(list(0).items.length, 200);
  assert.equal(list(200).items.length, 69);
  assert.equal(list(0).items[0]?.id, 269);
  assert.equal(list(200).items.at(-1)?.id, 1);
  assert.equal((demoSearch('GET', '/api/v1/alerts/269', null, all, AT) as typeof corpus.alerts[number]).summary, 'Checkout alert 269');
});

test('logs search, histogram, facets and context all derive from the same sample', () => {
  const search = (query: string, limit = 100) => call('POST', '/api/v1/logs/search', { ...range, query, limit }) as LogSearchResponse;
  const timeout = search('timeout');
  assert.deepEqual(timeout.logs.map((l) => l.id), ['4', '2']);
  assert.equal(timeout.sampleSize, 4);
  assert.deepEqual(search('service:checkout status:error').logs.map((l) => l.id), ['4']);
  assert.deepEqual(search('status:error').logs.map((l) => l.id), ['4', '2']);
  assert.deepEqual(search('does-not-exist').logs, []);
  assert.equal(search('does-not-exist').sampleSize, 4);
  assert.deepEqual(search('@http.status_code:>=500').logs.map((l) => l.id), ['4', '2']);
  const page = search('timeout', 1);
  assert.deepEqual(search('timeout', 1).logs.map((l) => l.id), ['4']);
  assert.deepEqual((call('POST', '/api/v1/logs/search', { ...range, query: 'timeout', limit: 1, cursor: page.nextCursor }) as LogSearchResponse).logs.map((l) => l.id), ['2']);
  const histogram = call('POST', '/api/v1/logs/histogram', { ...range, query: 'timeout', step: 60_000 }) as LogHistogramResponse;
  assert.equal(histogram.total, timeout.logs.length);
  assert.equal(histogram.series.reduce((n, s) => n + s.points.reduce((n, [, v]) => n + v, 0), 0), timeout.logs.length);
  const facets = call('POST', '/api/v1/logs/facets', { ...range, query: 'timeout', facets: ['team'] }) as LogFacetsResponse;
  assert.equal(facets.total, timeout.logs.length);
  assert.deepEqual(facets.facets.find((f) => f.field === 'service')?.values, [{ value: 'checkout', count: 1 }, { value: 'payments', count: 1 }]);
  assert.deepEqual(facets.facets.find((f) => f.field === 'team')?.values, [{ value: 'platform', count: 1 }, { value: 'storefront', count: 1 }]);
  assert.equal((call('GET', '/api/v1/logs/4') as LogEntry).message, 'Checkout request timeout after 5000ms');
  assert.equal((call('GET', '/api/v1/logs/4/context?before=1&after=1') as { before: LogEntry[] }).before[0]?.id, '3');
});

test('events search matches deployment prefixes and keeps counts, histogram and pagination on the same rows', () => {
  const list = (q: Record<string, string | number>) => call('GET', `/api/v1/events?${params({ ...range, ...q })}`) as ChangeEventList;
  const deploy = list({ q: 'deploy' });
  assert.deepEqual(deploy.events.map((e) => e.title), ['Deployed checkout 2.15.0', 'Deploy search indexer 1.2.0']);
  assert.equal(deploy.total, 2);
  assert.equal(deploy.sampleSize, 4);
  assert.equal(list({ q: 'does-not-exist' }).sampleSize, 4);
  assert.equal(list({ q: 'does-not-exist' }).total, 0);
  assert.equal(deploy.counts.deployment, 2);
  assert.equal(deploy.histogram.buckets.reduce((n, b) => n + (b.counts.deployment ?? 0), 0), 2);
  assert.deepEqual(list({ q: 'service:checkout', kind: 'deployment' }).events.map((e) => e.title), ['Deployed checkout 2.15.0']);
  assert.equal(list({ q: 'service:checkout', kind: 'deployment' }).counts.custom, 1);
  const first = list({ q: 'deploy', limit: 1 });
  assert.equal(first.nextCursor !== null, true);
  assert.equal(list({ q: 'deploy', limit: 1, cursor: first.nextCursor! }).events[0]?.title, 'Deploy search indexer 1.2.0');
  assert.equal((call('GET', '/api/v1/events/00000000-0000-4000-8000-000000000004') as typeof corpus.events[number]).kind, 'deployment');
});

test('missing sample ranges fall back to exact replay and invalid searches are explicit', () => {
  assert.equal(call('POST', '/api/v1/logs/search', { query: 'timeout', from: AT - 3 * 86_400_000, to: AT - 2 * 86_400_000 }), null);
  assert.equal(call('GET', `/api/v1/events?${params({ q: 'deploy', from: AT - 3 * 86_400_000, to: AT - 2 * 86_400_000 })}`), null);
  assert.throws(() => call('POST', '/api/v1/logs/search', { ...range, query: 'service:(' }), (e: unknown) => e instanceof DemoSearchError && e.status === 400 && /Invalid query/.test(e.message));
  assert.throws(() => call('GET', `/api/v1/events?${params({ ...range, cursor: 'bad' })}`), (e: unknown) => e instanceof DemoSearchError && e.status === 400 && e.message === 'Invalid cursor');
});
