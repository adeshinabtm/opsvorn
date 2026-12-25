// One inbox for every source: APM error spans, RUM browser errors, error logs that carry an
// exception, and SDK events, and the unified issues behind error tracking monitors.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consumeErrorLogs } from '../src/telemetry/errors/logs-consumer';
import { unifiedErrorIssues } from '../src/telemetry/errors/monitor';
import { pollErrorSources } from '../src/telemetry/errors/sources';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeSpans } from '../src/telemetry/traces/store';
import { span } from './apm-fixtures';
import { ACME_UUID, appleCrash, ddSession, encodeBody, IPHONE } from './mobile-helpers';
import { batch, bootRum, newSessionId, page, stack, type Json, type RumHarness } from './rum-helpers';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let h: RumHarness;

beforeAll(async () => {
  h = await bootRum();
});

afterAll(async () => {
  await h?.close();
});

const issuesOf = async (q: string) => (await h.api<Json>('GET', `/errors/issues?status=all&q=${encodeURIComponent(q)}`)).issues as Json[];

describe('error sources', () => {
  it('turns APM error spans into issues', async () => {
    const now = Date.now();
    const failing = (ms: number) =>
      span({
        service: 'orders-api',
        name: 'POST /orders',
        resource: 'POST /orders',
        kind: 'server',
        status: 'error',
        version: '5.1.0',
        startUs: ms * 1000,
        attributes: { 'http.method': 'POST', 'http.route': '/orders', 'http.status_code': 500 },
        events: [
          {
            timeUs: ms * 1000 + 100,
            name: 'exception',
            attributes: { 'exception.type': 'UniqueViolation', 'exception.message': 'duplicate key value violates unique constraint "orders_pkey"', 'exception.stacktrace': 'UniqueViolation: duplicate key\n    at insertOrder (/app/src/orders/repo.ts:42:9)\n    at createOrder (/app/src/orders/service.ts:17:5)' },
          },
        ],
      });
    await writeSpans(h.opsvorn.ctx, [failing(now - 3 * MINUTE), failing(now - 2 * MINUTE), failing(now - MINUTE)]);
    const issues = await issuesOf('service:orders-api');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ errorType: 'UniqueViolation', sources: ['apm'], count: 3, lastRelease: '5.1.0', culprit: 'insertOrder in src/orders/repo.ts' });
    const d = await h.api<Json>('GET', `/errors/issues/${issues[0]!.id}`);
    expect(d.latestEvent.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(d.latestEvent.tags).toMatchObject({ 'http.route': '/orders' });
  });

  it('turns RUM errors into issues', async () => {
    const app = await h.createApp({ name: 'Storefront', service: 'storefront-web' });
    const now = Date.now();
    const p = page(newSessionId(), 'https://shop.example.com/cart');
    await h.ingest(
      app,
      batch([
        p.view(now - 30_000),
        p.error(now - 20_000, { message: "Cannot read properties of null (reading 'qty')", type: 'TypeError', stack: stack("Cannot read properties of null (reading 'qty')", 'renderCart', 'https://shop.example.com/assets/cart.js', 12, 4) }),
        p.error(now - 10_000, { message: "Cannot read properties of null (reading 'qty')", type: 'TypeError', stack: stack("Cannot read properties of null (reading 'qty')", 'renderCart', 'https://shop.example.com/assets/cart.js', 12, 4) }),
      ]),
      { now },
    );
    const issues = await issuesOf('service:storefront-web');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ errorType: 'TypeError', sources: ['rum'], count: 2, platform: 'browser' });
    expect(issues[0]!.culprit).toContain('renderCart');
  });

  it('turns error logs with an exception into issues, and skips plain error logs', async () => {
    const now = Date.now();
    const chargeStack = 'CardDeclined: Your card was declined.\n    at charge (/app/src/billing/charge.ts:22:11)\n    at runJob (/app/src/jobs/runner.ts:80:7)';
    await writeLogs(h.opsvorn.ctx, [
      { timestamp: now - 2_000, status: 'error', message: 'charge failed', service: 'billing-worker', env: 'prod', attributes: { 'exception.type': 'CardDeclined', 'exception.message': 'Your card was declined.', 'exception.stacktrace': chargeStack }, tags: {} },
      { timestamp: now - 1_500, status: 'error', message: 'upstream returned 503', service: 'billing-worker', env: 'prod', attributes: {}, tags: {} },
      { timestamp: now - 1_000, status: 'warn', message: 'retrying', service: 'billing-worker', env: 'prod', attributes: { 'error.kind': 'Retry' }, tags: {} },
    ]);
    expect(await consumeErrorLogs(h.opsvorn.ctx, { lagMs: 0 })).toEqual({ read: 2, accepted: 1 });
    expect(await consumeErrorLogs(h.opsvorn.ctx, { lagMs: 0 })).toEqual({ read: 0, accepted: 0 });
    let issues = await issuesOf('service:billing-worker');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ errorType: 'CardDeclined', title: 'CardDeclined: Your card was declined.', sources: ['logs'], culprit: 'charge in src/billing/charge.ts' });

    // The same exception reported by an SDK joins the issue.
    await h.api('POST', '/errors/events', { service: 'billing-worker', env: 'prod', platform: 'node', stack: chargeStack });
    issues = await issuesOf('service:billing-worker');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ count: 2, sources: ['logs', 'sdk'] });
  });

  it('serves every source to error tracking monitors and facets', async () => {
    const now = Date.now();
    const range = { from: now - HOUR, to: now + MINUTE };
    const billing = await unifiedErrorIssues(h.opsvorn.ctx, { query: 'service:billing-worker', ...range });
    expect(billing.warnings).toEqual([]);
    expect(billing.issues.map((i) => [i.title, i.count])).toEqual([['CardDeclined: Your card was declined.', 2]]);
    const orders = await unifiedErrorIssues(h.opsvorn.ctx, { query: 'service:orders-api env:prod', ...range });
    expect(orders.issues.map((i) => i.count)).toEqual([3]);
    expect((await unifiedErrorIssues(h.opsvorn.ctx, { query: 'service:(', ...range })).warnings[0]).toMatch(/Invalid search/);

    const facets = await h.api<Json>('GET', '/errors/facets');
    expect(facets.sources.map((s: Json) => s.value).sort()).toEqual(['apm', 'logs', 'rum', 'sdk']);
    const sources = await h.api<Json>('GET', '/errors/sources');
    expect(sources.builtIn).toEqual(expect.arrayContaining([{ kind: 'logs', issues: 1 }, { kind: 'apm', issues: 1 }]));
  });

  it('counts each mobile crash once, from crash reporting, and other mobile errors from RUM', async () => {
    const app = await h.api<Json>('POST', '/mobile/apps', { name: 'Acme Shop iOS', service: 'acme-ios', platform: 'ios', env: 'prod' });
    const now = Date.now();
    const s = ddSession({ ...IPHONE, service: 'acme-ios', env: 'prod', version: '4.12.0' });
    const { body, headers } = encodeBody([
      s.view(now - 3000),
      s.crash(now - 2000, appleCrash({ uuid: ACME_UUID, offsets: [0x6000], type: 'SIGABRT', message: 'abort() called' })),
      s.error(now - 1000, 'The network connection was lost.'),
    ]);
    const res = await h.opsvorn.app.inject({ method: 'POST', url: '/api/v2/rum', payload: body, headers: { ...headers, 'dd-api-key': app.clientToken } });
    expect(res.json()).toMatchObject({ accepted: 3 });

    await pollErrorSources(h.opsvorn.ctx);
    await pollErrorSources(h.opsvorn.ctx);
    const issues = await issuesOf('service:acme-ios');
    expect(issues.map((i) => [i.errorType, i.sources, i.count]).sort()).toEqual([
      ['NetworkError', ['rum'], 1],
      ['SIGABRT', ['mobile'], 1],
    ]);
    const crash = await h.api<Json>('GET', `/errors/issues/${issues.find((i) => i.errorType === 'SIGABRT')!.id}`);
    expect(crash.latestEvent).toMatchObject({ level: 'fatal', release: '4.12.0' });
    expect(crash.latestEvent.context.mobile.appId).toBe(app.id);
  });
});
