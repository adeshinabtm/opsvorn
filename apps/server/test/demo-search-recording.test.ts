import assert from 'node:assert/strict';
import { test } from 'vitest';
import { captureDemoSearch } from '../scripts/demo-search';

const at = 1798236727484;

test('the recorder captures every alert detail, samples logs/events and deduplicates read-only requests', async () => {
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const data = await captureDemoSearch(async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.startsWith('/api/v1/alerts?')) {
      const offset = Number(new URL(path, 'http://demo').searchParams.get('offset'));
      return { total: 269, items: Array.from({ length: Math.min(200, 269 - offset) }, (_, i) => ({ id: offset + i + 1 })) };
    }
    if (path.startsWith('/api/v1/alerts/')) return { id: Number(path.split('/').at(-1)) };
    if (path === '/api/v1/logs/search') return { logs: [{ id: '1' }, { id: body?.query === '' ? '2' : '1' }] };
    if (path.startsWith('/api/v1/events?')) return { events: [{ id: 'a' }, { id: new URL(path, 'http://demo').searchParams.get('q') ? 'a' : 'b' }] };
    throw new Error(`Unexpected ${method} ${path}`);
  }, at);
  assert.equal(data.alerts.length, 269);
  assert.deepEqual(calls.filter((c) => c.path.startsWith('/api/v1/alerts?')).map((c) => c.path), [
    '/api/v1/alerts?status=all&limit=200&offset=0',
    '/api/v1/alerts?status=all&limit=200&offset=200',
  ]);
  assert.equal(calls.filter((c) => /^\/api\/v1\/alerts\/\d+$/.test(c.path)).length, 269);
  assert.deepEqual(calls.filter((c) => c.path === '/api/v1/logs/search').map((c) => c.body?.query), ['', '*timeout*', '*checkout*', 'service:checkout', 'service:checkout status:error', 'status:error']);
  assert.deepEqual(calls.filter((c) => c.path.startsWith('/api/v1/events?')).map((c) => new URL(c.path, 'http://demo').searchParams.get('q')), [null, '*deploy*', 'service:checkout']);
  assert.deepEqual(data.logs.map((l) => l.id), ['1', '2']);
  assert.deepEqual(data.events.map((e) => e.id), ['a', 'b']);
  assert.deepEqual(data.ranges.logs, { from: at - 7 * 86_400_000, to: at + 1 });
  assert.ok(calls.every((c) => c.method === 'GET' || (c.method === 'POST' && c.path === '/api/v1/logs/search')));
});

test('the recorder refuses incomplete alert pages rather than publishing a partial search', async () => {
  await assert.rejects(captureDemoSearch(async (_method, path) => path.startsWith('/api/v1/alerts?') ? { total: 1, items: [] } : null, at), /stopped at 0 of 1/);
});
