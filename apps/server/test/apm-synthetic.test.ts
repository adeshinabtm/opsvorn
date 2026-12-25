// Synthetic ↔ APM correlation: HTTP and API checks record client spans whose ids are the parent-ids
// of the traceparent headers they send, after the result is stored.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/api/helpers';
import { runCheck } from '../src/checks';
import { ingestResult } from '../src/engine/ingest';
import { fetchTrace } from '../src/telemetry/traces/spans';
import { writeSpans } from '../src/telemetry/traces/store';
import { syntheticSpans } from '../src/telemetry/traces/synthetic';
import { bootApm, span, type Session } from './apm-fixtures';

let s: Session;
let server: http.Server;
let origin: string;
const received: Array<{ path: string; traceparent: string | undefined }> = [];

beforeAll(async () => {
  s = await bootApm();
  server = http.createServer((req, res) => {
    received.push({ path: req.url ?? '', traceparent: req.headers.traceparent as string | undefined });
    if (req.url?.startsWith('/fail')) {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('unavailable');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, orderId: 'ord_123' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await s?.opsvorn.close();
});

interface StoredSpan {
  span_id: string;
  parent_span_id: string | null;
  name: string;
  resource: string;
  kind: string;
  status: string;
  host: string | null;
  attributes: Record<string, unknown>;
}

/** The synthetic spans are written fire-and-forget after the result commits: poll for them. */
async function spansOf(traceId: string, expected: number): Promise<StoredSpan[]> {
  for (let i = 0; i < 100; i++) {
    const found = rows<StoredSpan>(
      await s.opsvorn.ctx.db.execute(sql`
        select span_id, parent_span_id, name, resource, kind, status, host, attributes from spans where trace_id = ${traceId} order by start_time, span_id`),
    );
    if (found.length >= expected) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`spans of ${traceId} were not recorded`);
}

const parentIdOf = (header: string | undefined) => {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(header ?? '');
  if (!m) throw new Error(`bad traceparent ${header}`);
  return { traceId: m[1]!, parentId: m[2]! };
};

async function createMonitor(body: Record<string, unknown>): Promise<string> {
  return (await s.ok<{ id: string }>('POST', '/monitors', { body })).id;
}

describe('synthetic traces', () => {
  it('records the HTTP check span that the backend trace continues', async () => {
    const config = { url: `${origin}/health?token=secret` };
    const monitorId = await createMonitor({ type: 'http', name: 'Shop health', config });
    received.length = 0;
    const outcome = await runCheck('http', config, { timeoutMs: 5000 });
    expect(outcome.status).toBe('up');
    await ingestResult(s.opsvorn.ctx, { monitorId, locationId: 'local', outcome });

    const header = parentIdOf(received[0]?.traceparent);
    expect(header.traceId).toBe(outcome.traceId);
    const [stored] = await spansOf(header.traceId, 1);
    expect(stored).toMatchObject({
      span_id: header.parentId,
      parent_span_id: null,
      name: 'synthetics.http',
      kind: 'client',
      status: 'ok',
      host: 'local',
      resource: `GET ${origin.slice('http://'.length)}/health`,
    });
    expect(stored!.attributes).toMatchObject({
      'opsvorn.monitor.id': monitorId,
      'opsvorn.monitor.name': 'Shop health',
      'opsvorn.location': 'local',
      'http.method': 'GET',
      'http.url': `${origin}/health`,
      'http.status_code': 200,
      synthetic: true,
    });
    const [result] = rows<{ trace_id: string }>(await s.opsvorn.ctx.db.execute(sql`select trace_id from check_results where monitor_id = ${monitorId}`));
    expect(result!.trace_id).toBe(header.traceId);

    // The instrumented backend continues the header: its server span hangs below the synthetic span.
    await writeSpans(s.opsvorn.ctx, [
      span({ traceId: header.traceId, parentSpanId: header.parentId, service: 'shop-api', kind: 'server', startUs: Date.now() * 1000, attributes: { 'http.method': 'GET', 'http.route': '/health' } }),
    ]);
    const trace = await s.ok(`GET`, `/apm/traces/${header.traceId}`);
    expect(trace.synthetic).toEqual({ monitorId, monitorName: 'Shop health', location: 'local' });
    expect(trace.rootSpanId).toBe(header.parentId);
    expect(trace.spans.map((x: { service: string; depth: number }) => [x.service, x.depth])).toEqual([
      ['opsvorn-synthetics', 0],
      ['shop-api', 1],
    ]);
  });

  it('marks failing checks as errors without opening error-tracking issues', async () => {
    const config = { url: `${origin}/fail` };
    const monitorId = await createMonitor({ type: 'http', name: 'Failing page', config });
    const outcome = await runCheck('http', config, { timeoutMs: 5000 });
    expect(outcome.status).toBe('down');
    await ingestResult(s.opsvorn.ctx, { monitorId, locationId: 'eu-west', outcome });
    const [stored] = await spansOf(outcome.traceId!, 1);
    expect(stored).toMatchObject({ status: 'error', host: 'eu-west' });
    expect(stored!.attributes['http.status_code']).toBe(503);
    expect(rows(await s.opsvorn.ctx.db.execute(sql`select 1 from error_issues`))).toHaveLength(0);
  });

  it('records refused connections too', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    const outcome = await runCheck('http', { url: `http://127.0.0.1:${port}/` }, { timeoutMs: 3000 });
    expect(outcome.status).toBe('down');
    expect(outcome.traceId).toMatch(/^[0-9a-f]{32}$/);
    const spans = syntheticSpans({ id: 'm1', name: 'Closed', type: 'http' }, 'local', outcome);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ status: 'error', kind: 'client', traceId: outcome.traceId });
    expect(spans[0]!.statusMessage).toMatch(/ECONNREFUSED/);
  });

  it('records one child span per API test step', async () => {
    const config = {
      steps: [
        { name: 'Create order', method: 'POST', url: `${origin}/orders`, body: '{}', extract: [{ name: 'order', source: 'json', path: 'orderId' }] },
        { name: 'Fetch order', method: 'GET', url: `${origin}/orders/{{order}}` },
      ],
    };
    const monitorId = await createMonitor({ type: 'api', name: 'Order flow', config });
    received.length = 0;
    const outcome = await runCheck('api', config, { timeoutMs: 5000 });
    expect(outcome.status).toBe('up');
    await ingestResult(s.opsvorn.ctx, { monitorId, locationId: 'local', outcome });

    const stored = await spansOf(outcome.traceId!, 3);
    const [root, ...steps] = stored;
    expect(root).toMatchObject({ name: 'synthetics.api', parent_span_id: null, resource: 'Order flow', status: 'ok' });
    expect(steps.map((x) => [x.name, x.parent_span_id, x.resource, x.attributes['opsvorn.step.name']])).toEqual([
      ['synthetics.api.step', root!.span_id, `POST ${origin.slice('http://'.length)}/orders`, 'Create order'],
      ['synthetics.api.step', root!.span_id, `GET ${origin.slice('http://'.length)}/orders/?`, 'Fetch order'],
    ]);
    // Each request carries its own step span id as the parent-id.
    expect(received.map((r) => parentIdOf(r.traceparent))).toEqual(steps.map((x) => ({ traceId: outcome.traceId, parentId: x.span_id })));
  });

  it('names browser test spans and gives network steps protocol attributes', () => {
    const traceId = 'ab'.repeat(16);
    const outcome = {
      status: 'up' as const,
      latencyMs: 40,
      message: 'ok',
      traceId,
      details: {
        trace: {
          spanId: '1'.repeat(16),
          startUs: 1_700_000_000_000_000,
          durationUs: 40_000,
          steps: [
            { spanId: '2'.repeat(16), startUs: 1_700_000_000_001_000, durationUs: 9_000, name: 'Open cart', method: 'GET', url: 'https://shop.example.com/cart?session=secret', statusCode: 200 },
            { spanId: '3'.repeat(16), startUs: 1_700_000_000_010_000, durationUs: 2_000, name: 'Database port', method: 'TCP', url: 'tcp://[2001:db8::5]:5432' },
          ],
        },
      },
    };
    const [root, page, port] = syntheticSpans({ id: 'm1', name: 'Checkout', type: 'browser' }, 'local', outcome);
    expect(root).toMatchObject({ name: 'synthetics.browser', resource: 'Checkout', parentSpanId: null });
    expect(page).toMatchObject({ name: 'synthetics.browser.step', resource: 'GET shop.example.com/cart' });
    expect(page!.attributes).toMatchObject({ 'http.method': 'GET', 'http.url': 'https://shop.example.com/cart', 'http.status_code': 200 });
    expect(port).toMatchObject({ name: 'synthetics.browser.step', resource: 'TCP [2001:db8::5]:5432', kind: 'client' });
    expect(port!.attributes).toMatchObject({ 'network.protocol.name': 'tcp', 'server.address': '2001:db8::5', 'opsvorn.step.target': '[2001:db8::5]:5432' });
    expect(port!.attributes).not.toHaveProperty('http.method');
  });
});
