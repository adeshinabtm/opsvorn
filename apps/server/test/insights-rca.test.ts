// Root cause analysis: dimension ranking, dependency ordering and story grouping, change
// correlation, and the whole pipeline on stored spans (downstream failures, analyze API).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChangeEvent, InsightDetail, InsightFeed, AnalyzeResponse, InsightKind } from '../src/shared/insights';
import { runDetection } from '../src/telemetry/insights/engine';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import { bubbleUp, buildStories, dimensionHeadline, downstreamFailures, rankChanges, spanSpecs, type StoryNode } from '../src/telemetry/insights/rootcause';
import { bootApm, type Session } from './apm-fixtures';
import { writeSpans } from '../src/telemetry/traces/store';
import { MIN, trafficSpans, writeTraffic } from './insights-fixtures';

describe('dimension analysis', () => {
  it('ranks over-represented values and skips noise', () => {
    const specs = spanSpecs();
    specs.set('@region', { label: 'region', query: '@region', discovered: true });
    specs.set('@user.ref', { label: 'user.ref', query: '@user.ref', discovered: true });
    const selection = Array.from({ length: 100 }, (_, i) => ({
      version: i < 92 ? '2.15.0' : '2.14.2',
      host: `h${i % 4}`,
      'error.type': i < 80 ? 'NullPointerException' : 'Timeout',
      '@region': i % 2 ? 'us' : 'eu',
      '@user.ref': `u${i}`,
    }));
    const baseline = Array.from({ length: 200 }, (_, i) => ({ version: i < 10 ? '2.15.0' : '2.14.2', host: `h${i % 4}`, '@region': i % 2 ? 'us' : 'eu', '@user.ref': `u${i}` }));
    const dims = bubbleUp(selection, baseline, specs);
    expect(dims.map((d) => d.field).slice(0, 2)).toEqual(['version', 'error.type']);
    expect(dims[0]!.values[0]).toMatchObject({ value: '2.15.0', selectionPct: 92, baselinePct: 5, diff: 87, query: 'version:2.15.0' });
    expect(dims[1]!.values.map((v) => v.value)).toEqual(['NullPointerException', 'Timeout']);
    // Evenly spread hosts, same-share regions and high-cardinality attributes are not reported.
    expect(dims.map((d) => d.field)).not.toContain('host');
    expect(dims.map((d) => d.field)).not.toContain('@region');
    expect(dims.map((d) => d.field)).not.toContain('@user.ref');
    expect(dimensionHeadline(dims[0]!, 'failed requests', 'requests before')).toBe('92% of failed requests have Version 2.15.0 (vs 5% of requests before)');
  });

  it('folds attributes that split the records exactly like a dimension already listed', () => {
    const specs = spanSpecs();
    for (const f of ['http.route', 'url.path', 'tenant']) specs.set(`@${f}`, { label: f, query: `@${f}`, discovered: true });
    const rec = (route: string, canary: boolean, tenant: string) => ({
      resource_name: `POST ${route}`,
      '@http.route': route,
      '@url.path': route,
      '@tenant': tenant,
      version: canary ? '2.15.0' : '2.14.2',
      host: canary ? 'canary-1' : 'web-1',
    });
    const selection = Array.from({ length: 50 }, (_, i) => rec('/checkout', true, i < 45 ? 'acme' : 'globex'));
    const baseline = Array.from({ length: 100 }, (_, i) => rec(i < 43 ? '/checkout' : '/cart/items', false, i % 5 ? 'globex' : 'acme'));
    const dims = bubbleUp(selection, baseline, specs);
    const fields = dims.map((d) => d.field);
    expect(dims.find((d) => d.field === 'resource_name')?.aliases).toEqual(['http.route', 'url.path']);
    expect(fields).not.toContain('@http.route');
    expect(fields).not.toContain('@url.path');
    // A merely correlated attribute stays, and built-in dimensions are never folded into each other.
    expect(fields).toEqual(expect.arrayContaining(['@tenant', 'version', 'host']));
    expect(dims.find((d) => d.field === 'host')?.aliases).toBeUndefined();
  });

  it('reports the common values when there is no baseline', () => {
    const dims = bubbleUp(
      Array.from({ length: 10 }, () => ({ version: '1.0.0' })),
      [],
      spanSpecs(),
    );
    expect(dims[0]).toMatchObject({ field: 'version', values: [{ value: '1.0.0', selectionPct: 100, baselinePct: 0 }] });
  });
});

describe('stories', () => {
  const T = 1_800_000_000_000;
  const node = (id: string, kind: InsightKind, service: string, startedAt: number, resource: string | null = null, env = 'prod'): StoryNode => ({ id, kind, service, env, resource, startedAt });

  it('orders insights along the dependency graph and groups them into stories', () => {
    const nodes = [
      node('gw', 'error_rate', 'gateway', T + 2 * MIN),
      node('co', 'error_rate', 'checkout', T + MIN),
      node('co-ep', 'error_rate', 'checkout', T + MIN, 'POST /checkout'),
      node('pay', 'error_rate', 'payments', T),
      node('pay-lat', 'latency', 'payments', T + MIN),
      node('search', 'latency', 'search', T),
      node('late', 'error_rate', 'checkout', T + 50 * MIN, 'GET /cart'),
      node('staging', 'error_rate', 'payments', T, null, 'staging'),
    ];
    const edges: Array<[string, string]> = [
      ['gateway', 'checkout'],
      ['checkout', 'payments'],
      ['gateway', 'search'],
    ];
    const s = buildStories(nodes, edges);
    expect(s.get('gw')!.chain).toEqual(['pay', 'co', 'gw']);
    expect(s.get('co-ep')!.chain).toEqual(['pay', 'co', 'co-ep']);
    // Same service: the error rate explains the latency.
    expect(s.get('pay-lat')!.chain).toEqual(['pay', 'pay-lat']);
    expect(s.get('pay')!.root).toBe('pay');
    // Unrelated service, too late, other environment: separate stories.
    expect(s.get('search')!.root).toBe('search');
    expect(s.get('late')!.root).toBe('late');
    expect(s.get('staging')!.root).toBe('staging');
  });

  it('tolerates noisy starts: a callee anomaly starting a few minutes after its caller still explains it', () => {
    const edges: Array<[string, string]> = [['checkout', 'payments']];
    const s = buildStories([node('co', 'error_rate', 'checkout', T), node('pay', 'error_rate', 'payments', T + 8 * MIN)], edges);
    expect(s.get('co')!.chain).toEqual(['pay', 'co']);
    const later = buildStories([node('co', 'error_rate', 'checkout', T), node('pay', 'error_rate', 'payments', T + 12 * MIN)], edges);
    expect(later.get('co')!.root).toBe('co');
  });

  it('prefers a deployment of the same service as the root', () => {
    const s = buildStories([node('deploy', 'deployment', 'checkout', T - 20 * MIN), node('err', 'error_rate', 'checkout', T), node('issue', 'error_issue', 'checkout', T)], []);
    expect(s.get('err')!.chain).toEqual(['deploy', 'err']);
    expect(s.get('issue')!.chain).toEqual(['deploy', 'issue']);
  });
});

describe('change correlation', () => {
  const T = 1_800_000_000_000;
  const ev = (id: string, minutesBefore: number, kind: ChangeEvent['kind'], service: string | null): ChangeEvent => ({
    id,
    ts: T - minutesBefore * MIN,
    kind,
    title: id,
    text: '',
    service,
    env: 'prod',
    version: null,
    tags: {},
    source: 'api',
    url: null,
    author: null,
    aggregationKey: null,
    alertType: 'info',
    priority: 'normal',
    host: null,
    meta: {},
    createdAt: T,
  });

  it('ranks same-service deployments first, then story services, then global changes', () => {
    const ranked = rankChanges(
      [ev('global-infra', 2, 'infrastructure', null), ev('payments-deploy', 10, 'deployment', 'payments'), ev('checkout-flag', 1, 'feature_flag', 'checkout'), ev('checkout-deploy', 4, 'deployment', 'checkout')],
      { service: 'checkout', startedAt: T, kind: 'error_rate' },
      new Set(['checkout', 'payments']),
    );
    expect(ranked.map((c) => c.id)).toEqual(['checkout-deploy', 'checkout-flag', 'payments-deploy', 'global-infra']);
    expect(ranked[0]!.reason).toBe('same service, 4 min before');
    expect(ranked[2]!.reason).toBe('payments, in this story, 10 min before');
    expect(ranked[3]!.reason).toBe('global change, 2 min before');
    // Worded for a downstream member of the story: its own service is "same service".
    const forPayments = rankChanges([ev('payments-deploy', 10, 'deployment', 'payments'), ev('checkout-deploy', 4, 'deployment', 'checkout')], { service: 'checkout', startedAt: T, kind: 'error_rate' }, new Set(['checkout', 'payments']), 'payments');
    expect(forPayments.map((c) => c.reason)).toEqual(['checkout, in this story, 4 min before', 'same service, 10 min before']);
  });
});

describe('root cause pipeline on stored spans', () => {
  let s: Session;
  const T = Math.floor((Date.now() - MIN) / (2 * MIN)) * 2 * MIN + 30_000;
  const outage = T - 9 * MIN;
  let feed: InsightFeed;

  beforeAll(async () => {
    s = await bootApm();
    const ctx = s.opsvorn.ctx;
    const checkout = (from: number, to: number, keep: boolean) =>
      writeTraffic(ctx, {
        service: 'checkout',
        route: '/api/checkout',
        from,
        to,
        perMinute: 20,
        keep,
        seed: from % 1000,
        downstream: { service: 'payments', name: 'POST payments/charge', failsWith: true },
        errorRate: (t) => (t >= outage ? 0.4 : 0.01),
        attrs: (_t, error, r) => ({ 'payment.provider': error || r() < 0.3 ? 'stripe' : 'adyen' }),
      });
    await checkout(T - 150 * MIN, T - 40 * MIN, false);
    await checkout(T - 40 * MIN, T, true);
    await writeChangeEvent(ctx, { ts: outage - 2 * MIN, kind: 'infrastructure', title: 'Stripe API degraded', service: 'payments', env: 'prod', alertType: 'warning' });
    const stats = await runDetection(ctx, { now: T });
    expect(stats.errors).toEqual([]);
    feed = await s.ok('GET', `/insights?from=${T - 2 * 60 * MIN}&to=${T + MIN}`);
  }, 120_000);

  afterAll(async () => {
    await s?.opsvorn.close();
  });

  it('groups the caller and the failing dependency into one story rooted at the dependency', () => {
    // One story: the new payments error is the root, the payments and checkout error rates follow.
    expect(feed.stories).toHaveLength(1);
    const story = feed.stories[0]!;
    expect(story.lead).toMatchObject({ service: 'payments', kind: 'error_issue', isRoot: true });
    expect(story.lead.title).toBe('Spike of HTTP 503 errors on payments');
    expect(story.members.map((m) => `${m.kind}:${m.service}`).sort()).toEqual(['error_issue:checkout', 'error_rate:checkout', 'error_rate:payments']);
  });

  it('explains the caller by its failing downstream calls and the change before the start', async () => {
    const ref = feed.stories[0]!.members.find((m) => m.service === 'checkout' && m.kind === 'error_rate')!;
    const d = await s.ok<InsightDetail>('GET', `/insights/${ref.id}`);
    const chain = d.causes.chain.map((c) => `${c.kind}:${c.service}`);
    expect(chain[0]).toBe('error_issue:payments');
    expect(chain.at(-1)).toBe('error_rate:checkout');
    // Cards name the story's root cause, not just the next link of the chain.
    expect(d.cause).toBe('Likely caused by spike of HTTP 503 errors on payments');
    expect(d.causes.downstream[0]).toMatchObject({ peer: 'payments' });
    expect(d.causes.downstream[0]!.pct).toBeGreaterThanOrEqual(90);
    expect(d.causes.headline).toMatch(/^Calls to payments failed in \d+% of/);
    expect(d.causes.changes[0]).toMatchObject({ title: 'Stripe API degraded', kind: 'infrastructure' });
    expect(d.causes.changes[0]!.reason).toMatch(/payments, in this story/);
    expect(d.related.some((r) => r.service === 'payments')).toBe(true);
    expect(d.samples.traces.length).toBeGreaterThan(0);
    expect(d.samples.traces.every((t) => t.status === 'error')).toBe(true);
    expect(d.activity[0]!.type).toBe('detected');
    // The payments provider attribute is over-represented in the failed requests.
    const provider = d.causes.dimensions.find((x) => x.field === '@payment.provider');
    expect(provider?.values[0]).toMatchObject({ value: 'stripe', selectionPct: 100 });
  });

  it('analyzes any span selection on demand against the same query without the error condition', async () => {
    const res = await s.ok<AnalyzeResponse>('POST', '/insights/analyze', { body: { selection: { query: 'service:checkout status:error', from: T - 30 * MIN, to: T, entryOnly: true } } });
    expect(res.selection.count).toBeGreaterThan(50);
    expect(res.baseline.query).toMatch(/service:checkout/);
    expect(res.baseline.query).toMatch(/(-|NOT )status:error/);
    expect(res.selection.label).not.toBe('selection');
    expect(res.baseline.count).toBeGreaterThan(res.selection.count);
    const provider = res.dimensions.find((x) => x.field === '@payment.provider');
    expect(provider?.values[0]).toMatchObject({ value: 'stripe', selectionPct: 100 });
    // Without a problem condition the baseline is the preceding window.
    const prev = await s.ok<AnalyzeResponse>('POST', '/insights/analyze', { body: { selection: { query: 'service:checkout', from: T - 9 * MIN, to: T } } });
    expect(prev.baseline.from).toBe(T - 18 * MIN);
    expect(prev.baseline.to).toBe(T - 9 * MIN);
    expect(prev.dimensions.find((x) => x.field === 'status')?.values[0]).toMatchObject({ value: 'error' });
  });

  it('names a failed call after the service that served it, not the caller\'s peer name', async () => {
    const from = T - 6 * MIN;
    const spans = trafficSpans({
      service: 'cart',
      from,
      to: T,
      perMinute: 5,
      errorRate: () => 0.5,
      downstream: { service: 'inventory', name: 'inventory.v1.Stock/Reserve', peer: 'inventory.v1.Stock', failsWith: true },
    });
    const res = await writeSpans(s.opsvorn.ctx, spans, { keep: true, weight: 1 });
    expect(res.rejected).toBeFalsy();
    const failed = spans.filter((x) => x.service === 'cart' && x.kind === 'server' && x.status === 'error').map((x): [string, string] => [x.traceId, x.spanId]);
    expect(failed.length).toBeGreaterThan(5);
    const { downstream, paths } = await downstreamFailures(s.opsvorn.ctx, 'cart', failed, { from, to: T });
    expect(downstream).toEqual([{ peer: 'inventory', count: failed.length, pct: 100 }]);
    expect(paths.get('inventory')).toEqual(['cart', 'inventory']);
  });
});
