import { describe, expect, it } from 'vitest';
import { evaluateAssertions, extractValues, parseStatusRanges, statusMatches, type ResponseContext } from '../src/checks/assertions';
import type { Assertion } from '../src/shared/types';

const ctx: ResponseContext = {
  statusCode: 200,
  headers: { 'content-type': 'application/json; charset=utf-8', 'x-request-id': 'abc-123' },
  body: JSON.stringify({ status: 'ok', ok: true, count: 42, version: '1.10.0', items: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], nothing: null }),
  latencyMs: 180,
};
const check = (a: Assertion, c: ResponseContext = ctx) => evaluateAssertions([a], c)[0]!;

describe('expected status ranges', () => {
  it('parses ranges and single codes', () => {
    expect(parseStatusRanges('200-299, 301,302')).toEqual([
      [200, 299],
      [301, 301],
      [302, 302],
    ]);
    expect(statusMatches(204)).toBe(true);
    expect(statusMatches(301, '200-299,301')).toBe(true);
    expect(statusMatches(404, '200-299,301')).toBe(false);
    expect(() => parseStatusRanges('2xx')).toThrow(/Invalid status range/);
  });
});

describe('assertions', () => {
  it('compares JSON values with type-aware equality', () => {
    expect(check({ source: 'json', property: '$.status', operator: 'eq', target: 'ok' }).passed).toBe(true);
    expect(check({ source: 'json', property: '$.ok', operator: 'eq', target: 'true' }).passed).toBe(true);
    expect(check({ source: 'json', property: 'count', operator: 'eq', target: '42.0' }).passed).toBe(true);
    expect(check({ source: 'json', property: '$.items[1].name', operator: 'neq', target: 'a' }).passed).toBe(true);
    expect(check({ source: 'json', property: '$.items.length', operator: 'gte', target: 2 }).passed).toBe(true);
  });

  it('explains failures with the actual value', () => {
    const r = check({ source: 'json', property: '$.status', operator: 'eq', target: 'healthy' });
    expect(r.passed).toBe(false);
    expect(r.message).toBe('json $.status = "healthy" (actual: ok)');
    expect(check({ source: 'json', property: '$.missing', operator: 'eq', target: 'x' }).message).toContain('(actual: missing)');
  });

  it('distinguishes missing and null values', () => {
    expect(check({ source: 'json', property: '$.missing', operator: 'not_exists' }).passed).toBe(true);
    expect(check({ source: 'json', property: '$.nothing', operator: 'exists' }).passed).toBe(false);
    expect(check({ source: 'json', property: '$.count', operator: 'exists' }).passed).toBe(true);
  });

  it('reads headers case-insensitively', () => {
    expect(check({ source: 'header', property: 'Content-Type', operator: 'contains', target: 'application/json' }).passed).toBe(true);
    expect(check({ source: 'header', property: 'X-Missing', operator: 'exists' }).passed).toBe(false);
  });

  it('compares numbers for status and latency', () => {
    expect(check({ source: 'status', operator: 'eq', target: 200 }).passed).toBe(true);
    expect(check({ source: 'latency', operator: 'lt', target: 200 }).passed).toBe(true);
    expect(check({ source: 'latency', operator: 'lt', target: '100' }).passed).toBe(false);
    expect(check({ source: 'json', property: '$.status', operator: 'gt', target: 1 }).passed).toBe(false);
  });

  it('matches body text and regular expressions without throwing on bad patterns', () => {
    expect(check({ source: 'body', operator: 'contains', target: '"status":"ok"' }).passed).toBe(true);
    expect(check({ source: 'body', operator: 'not_contains', target: 'error' }).passed).toBe(true);
    expect(check({ source: 'body', operator: 'matches', target: '"count":\\d+' }).passed).toBe(true);
    expect(check({ source: 'body', operator: 'matches', target: '(' }).passed).toBe(false);
  });

  it('fails JSON assertions when the body is not JSON', () => {
    expect(check({ source: 'json', property: '$.status', operator: 'exists' }, { ...ctx, body: '<html>oops</html>' }).passed).toBe(false);
  });
});

describe('value extraction for multi-step API checks', () => {
  it('extracts from JSON, headers, regex and status', () => {
    expect(
      extractValues(
        [
          { name: 'first', source: 'json', path: '$.items[0].id' },
          { name: 'requestId', source: 'header', path: 'X-Request-Id' },
          { name: 'version', source: 'body_regex', path: '"version":"([^"]+)"' },
          { name: 'code', source: 'status' },
          { name: 'item', source: 'json', path: '$.items[1]' },
          { name: 'absent', source: 'json', path: '$.missing' },
        ],
        ctx,
      ),
    ).toEqual({ first: '1', requestId: 'abc-123', version: '1.10.0', code: '200', item: '{"id":2,"name":"b"}' });
  });
});
