// Insights REST API: service definitions and ownership, paging rules and mutes, the feed, actions,
// settings, retention and permissions.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Insight, InsightDetail, InsightFeed, InsightMute, InsightRule, InsightSettings, OwnershipSummary, ServiceDefinition, ServiceDefinitionImportResult, ServiceOwnership } from '../src/shared/insights';
import { applyInsightRetention, runDetection } from '../src/telemetry/insights/engine';
import { bootApm, type Session } from './apm-fixtures';
import { MIN, writeTraffic } from './insights-fixtures';

let s: Session;
let viewer: string;
let responder: { id: string; cookie: string };
let checkoutOncall: { id: string };
let paymentsOncall: { id: string };

beforeAll(async () => {
  s = await bootApm();
  viewer = (await s.addUser('Vera', 'viewer')).cookie;
  responder = await s.addUser('Rita', 'responder');
  const policy = await s.ok<{ id: string }>('POST', '/escalation-policies', { body: { name: 'Checkout policy', steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: responder.id }] }] } });
  checkoutOncall = await s.ok('POST', '/services', { body: { name: 'Checkout On-call', escalationPolicyId: policy.id } });
  paymentsOncall = await s.ok('POST', '/services', { body: { name: 'Payments On-call' } });
}, 60_000);

afterAll(async () => {
  await s?.opsvorn.close();
});

describe('service definitions', () => {
  it('creates, merges, validates and deletes definitions', async () => {
    const created = await s.call('POST', '/service-definitions', { body: { service: 'inventory', team: 'supply', tier: 'medium', tags: ['lang:go'] } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ service: 'inventory', team: 'supply', tier: 'medium', description: '', tags: ['lang:go'], oncallServiceId: null });
    expect((await s.call('POST', '/service-definitions', { body: { service: 'inventory' } })).statusCode).toBe(409);
    // PUT merges: unspecified fields are kept, null clears.
    const updated = await s.ok<ServiceDefinition>('PUT', '/service-definitions/inventory', { body: { description: 'Stock levels', tier: null, oncallServiceId: paymentsOncall.id } });
    expect(updated).toMatchObject({ team: 'supply', description: 'Stock levels', tier: null, oncallServiceName: 'Payments On-call' });
    expect((await s.call('PUT', '/service-definitions/inventory', { body: { docsUrl: 'javascript:alert(1)' } })).statusCode).toBe(400);
    expect((await s.call('PUT', '/service-definitions/inventory', { body: { tier: 'tier-9000' } })).statusCode).toBe(400);
    expect((await s.call('PUT', '/service-definitions/inventory', { body: { oncallServiceId: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(400);
    // Same role as the catalog, which edits the same definitions.
    expect((await s.call('POST', '/service-definitions', { body: { service: 'nope' }, cookie: viewer })).statusCode).toBe(403);
    expect((await s.call('PUT', '/service-definitions/inventory', { body: { tier: 'high' }, cookie: responder.cookie })).statusCode).toBe(200);
    expect((await s.call('GET', '/service-definitions/inventory', { cookie: viewer })).statusCode).toBe(200);
    expect((await s.call('DELETE', '/service-definitions/inventory')).statusCode).toBe(204);
    expect((await s.call('GET', '/service-definitions/inventory')).statusCode).toBe(404);
    expect((await s.call('DELETE', '/service-definitions/inventory')).statusCode).toBe(404);
  });

  it('imports Datadog service definitions (YAML, several documents)', async () => {
    const yaml = `schema-version: v2.2
dd-service: payments
team: payments-team
display-name: Payments API
tier: tier1
lifecycle: production
contacts:
  - type: slack
    contact: https://acme.slack.com/archives/C123
  - type: email
    contact: payments@acme.io
    name: Payments team
links:
  - name: Runbook
    type: runbook
    url: https://wiki.acme.io/payments/runbook
  - name: Source
    type: repo
    url: https://github.com/acme/payments
tags: ["lang:go", "cost-center:42"]
integrations:
  pagerduty:
    service-url: https://acme.pagerduty.com/service-directory/PX
extensions:
  opsvorn/oncall-service: payments on-call
  acme/custom: 1
---
schema-version: v2
dd-service: search
dd-team: discovery
---
description: no service name
`;
    const res = await s.ok<ServiceDefinitionImportResult>('POST', '/service-definitions/import', { body: { yaml } });
    expect(res.imported).toEqual([
      { service: 'payments', created: true },
      { service: 'search', created: true },
    ]);
    expect(res.errors).toEqual([{ index: 2, message: '"dd-service" is required' }]);
    expect(res.unsupported).toEqual(
      expect.arrayContaining([
        { service: 'payments', field: 'integrations' },
        { service: 'payments', field: 'extensions.acme/custom' },
      ]),
    );
    const payments = await s.ok<ServiceDefinition>('GET', '/service-definitions/payments');
    expect(payments).toMatchObject({
      displayName: 'Payments API',
      team: 'payments-team',
      tier: 'high',
      lifecycle: 'production',
      oncallServiceId: paymentsOncall.id,
      runbookUrl: 'https://wiki.acme.io/payments/runbook',
      repoUrl: 'https://github.com/acme/payments',
      chatChannel: 'https://acme.slack.com/archives/C123',
      tags: ['lang:go', 'cost-center:42'],
    });
    expect(payments.contacts).toContainEqual({ type: 'email', contact: 'payments@acme.io', name: 'Payments team' });
    expect((await s.ok<ServiceDefinition>('GET', '/service-definitions/search')).team).toBe('discovery');
    // Re-importing updates in place.
    const again = await s.ok<ServiceDefinitionImportResult>('POST', '/service-definitions/import', { body: [{ 'dd-service': 'search', team: 'search-team' }] });
    expect(again.imported).toEqual([{ service: 'search', created: false }]);
    expect((await s.ok<ServiceDefinition>('GET', '/service-definitions/search')).team).toBe('search-team');
    expect((await s.call('POST', '/service-definitions/import', { body: { yaml: 'a: [' } })).statusCode).toBe(400);
  });

  it('shows who is on call for a service and pages its owners', async () => {
    await s.ok('PUT', '/service-definitions/checkout', {
      body: { team: 'web-store', tier: 'critical', oncallServiceId: checkoutOncall.id, runbookUrl: 'https://wiki.acme.io/checkout', links: [{ name: 'Dashboard', url: 'https://grafana.acme.io/d/checkout', type: 'dashboard' }] },
    });
    const own = await s.ok<ServiceOwnership>('GET', '/service-ownership/checkout', { cookie: viewer });
    expect(own.definition?.team).toBe('web-store');
    expect(own.onCall).toMatchObject({ serviceId: checkoutOncall.id, serviceName: 'Checkout On-call', policyName: 'Checkout policy', users: [{ id: responder.id, name: 'Rita' }], openAlerts: 0 });
    expect(await s.ok<ServiceOwnership>('GET', '/service-ownership/unknown-svc')).toEqual({ service: 'unknown-svc', definition: null, onCall: null });

    const all = await s.ok<{ services: OwnershipSummary[] }>('GET', '/service-ownership');
    expect(all.services.find((x) => x.service === 'checkout')).toEqual({ service: 'checkout', team: 'web-store', tier: 'critical', oncallServiceId: checkoutOncall.id, oncallServiceName: 'Checkout On-call', onCall: ['Rita'] });
    const owned = await s.ok<{ services: OwnershipSummary[] }>('GET', `/service-ownership?oncallServiceId=${checkoutOncall.id}`);
    expect(owned.services.map((x) => x.service)).toEqual(['checkout']);

    expect((await s.call('POST', '/service-ownership/checkout/page', { body: {}, cookie: viewer })).statusCode).toBe(403);
    const page = await s.ok<{ alertId: number; created: boolean; serviceName: string }>('POST', '/service-ownership/checkout/page', { body: { summary: 'Checkout looks broken' }, cookie: responder.cookie });
    expect(page).toMatchObject({ created: true, serviceId: checkoutOncall.id, serviceName: 'Checkout On-call' });
    const alert = await s.ok<{ summary: string; severity: string; serviceId: string }>('GET', `/alerts/${page.alertId}`);
    expect(alert).toMatchObject({ summary: 'Checkout looks broken', severity: 'high', serviceId: checkoutOncall.id });
    expect((await s.call('POST', '/service-ownership/search/page', { body: {} })).statusCode).toBe(400);
    expect((await s.call('POST', '/service-ownership/unknown-svc/page', { body: {} })).statusCode).toBe(404);
    await s.ok('POST', `/alerts/${page.alertId}/resolve`);
  });
});

describe('insights', () => {
  const T2 = Math.floor((Date.now() - 2 * MIN) / (2 * MIN)) * 2 * MIN + 30_000;
  const T1 = T2 - 30 * MIN;
  const FROM = T1 - 140 * MIN;
  const spike = (t: number) => t >= T1 - 8 * MIN && t < T1 + 4 * MIN;
  let rule: InsightRule;
  let mute: InsightMute;
  let checkoutRoot: Insight;
  let cartRoot: Insight;

  beforeAll(async () => {
    for (const [i, service] of ['checkout', 'search', 'cart'].entries()) {
      await writeTraffic(s.opsvorn.ctx, { service, route: `/api/${service}`, from: FROM, to: T2, perMinute: 20, weight: 2, seed: i + 1, errorRate: (t) => (spike(t) ? 0.3 : 0.01) });
    }
  }, 120_000);

  it('validates and stores paging rules and mutes', async () => {
    expect((await s.call('POST', '/insights/rules', { body: { name: 'x' }, cookie: responder.cookie })).statusCode).toBe(403);
    expect((await s.call('POST', '/insights/rules', { body: { name: 'x', kinds: ['nope'] } })).statusCode).toBe(400);
    const created = await s.call('POST', '/insights/rules', { body: { name: 'Page owners', service: '*', minSeverity: 'warning' } });
    expect(created.statusCode).toBe(201);
    rule = created.json();
    expect(rule).toMatchObject({ name: 'Page owners', enabled: true, service: '*', env: null, kinds: [], minSeverity: 'warning', target: 'owner', lastTriggeredAt: null });
    const off = await s.ok<InsightRule>('POST', '/insights/rules', { body: { name: 'Disabled', enabled: false, target: 'service', oncallServiceId: paymentsOncall.id } });
    expect(off.oncallServiceName).toBe('Payments On-call');
    expect((await s.ok<InsightRule>('PUT', `/insights/rules/${off.id}`, { body: { name: 'Disabled rule' } })).name).toBe('Disabled rule');
    expect((await s.call('DELETE', `/insights/rules/${off.id}`)).statusCode).toBe(204);
    expect((await s.ok<{ rules: InsightRule[] }>('GET', '/insights/rules', { cookie: viewer })).rules.map((r) => r.id)).toEqual([rule.id]);

    const m = await s.call('POST', '/insights/mutes', { body: { service: 'search', kinds: ['error_rate', 'error_issue'], reason: 'Known flaky backend' }, cookie: responder.cookie });
    expect(m.statusCode).toBe(201);
    mute = m.json();
    expect(mute).toMatchObject({ service: 'search', kinds: ['error_rate', 'error_issue'], reason: 'Known flaky backend', until: null, createdBy: 'Rita' });
    expect((await s.call('POST', '/insights/mutes', { body: { service: 'x' }, cookie: viewer })).statusCode).toBe(403);
  });

  it('pages the owning team of a story, once, and records a failed page when nobody owns the service', async () => {
    const stats = await runDetection(s.opsvorn.ctx, { now: T1, rca: false });
    expect(stats.errors).toEqual([]);
    expect(stats.paged).toBe(1);
    const feed = await s.ok<InsightFeed>('GET', `/insights?from=${T1 - 60 * MIN}&to=${T1 + MIN}`);
    const leads = feed.stories.map((c) => c.lead);
    expect(leads.map((l) => l.service).sort()).toEqual(['cart', 'checkout']);
    checkoutRoot = leads.find((l) => l.service === 'checkout')!;
    cartRoot = leads.find((l) => l.service === 'cart')!;
    expect(checkoutRoot.alertId).toBeGreaterThan(0);
    expect(cartRoot.alertId).toBeNull();

    const alert = await s.ok<{ summary: string; serviceId: string; source: string; status: string; details: string }>('GET', `/alerts/${checkoutRoot.alertId}`);
    expect(alert).toMatchObject({ serviceId: checkoutOncall.id, source: 'insights', status: 'triggered' });
    expect(alert.summary).toBe(`[Insights] ${checkoutRoot.title}`);
    expect(alert.details).toContain(`http://opsvorn.test/insights/${checkoutRoot.id}`);
    const detail = await s.ok<InsightDetail>('GET', `/insights/${checkoutRoot.id}`);
    expect(detail.alert).toMatchObject({ id: checkoutRoot.alertId, status: 'triggered', serviceName: 'Checkout On-call' });
    expect(detail.activity.map((a) => a.type)).toContain('paged');
    const cart = await s.ok<InsightDetail>('GET', `/insights/${cartRoot.id}`);
    expect(cart.activity.find((a) => a.type === 'page_failed')?.message).toMatch(/no on-call service owns cart/);
    expect((await s.ok<{ rules: InsightRule[] }>('GET', '/insights/rules')).rules[0]!.lastTriggeredAt).toBe(T1);

    // A second run does not page again.
    expect((await runDetection(s.opsvorn.ctx, { now: T1 + 2 * MIN, rca: false })).paged).toBe(0);
  });

  it('hides muted insights from the feed unless asked', async () => {
    const feed = await s.ok<InsightFeed>('GET', `/insights?from=${T1 - 60 * MIN}&to=${T1 + MIN}`);
    expect(feed.counts.muted).toBeGreaterThan(0);
    expect(feed.stories.some((c) => c.lead.service === 'search')).toBe(false);
    const withMuted = await s.ok<InsightFeed>('GET', `/insights?from=${T1 - 60 * MIN}&to=${T1 + MIN}&muted=1`);
    const search = withMuted.stories.find((c) => c.lead.service === 'search')!.lead;
    expect(search.muted).toBe(true);
    // Muted: never paged, no failed page either.
    const d = await s.ok<InsightDetail>('GET', `/insights/${search.id}`);
    expect(d.activity.map((a) => a.type)).not.toContain('page_failed');
    // Filters and counts.
    const onlySearch = await s.ok<InsightFeed>('GET', `/insights?from=${T1 - 60 * MIN}&to=${T1 + MIN}&service=search&muted=1&kind=error_rate`);
    // The story's root (its error issue) does not match the kind filter: the matching member leads.
    expect(search.kind).toBe('error_issue');
    expect(onlySearch.stories).toHaveLength(1);
    expect(onlySearch.stories[0]).toMatchObject({ id: search.id, lead: { kind: 'error_rate', service: 'search', storyId: search.id, isRoot: false } });
    expect(onlySearch.total).toBe(1);
    const text = await s.ok<InsightFeed>('GET', `/insights?from=${T1 - 60 * MIN}&to=${T1 + MIN}&q=cart`);
    expect(text.stories.map((c) => c.lead.service)).toEqual(['cart']);
    expect((await s.ok<{ mutes: InsightMute[] }>('GET', '/insights/mutes')).mutes.map((x) => x.id)).toEqual([mute.id]);
    expect((await s.call('DELETE', `/insights/mutes/${mute.id}`, { cookie: responder.cookie })).statusCode).toBe(204);
    // A mute created from an insight is recorded in its activity.
    await s.ok('POST', '/insights/mutes', { body: { service: 'search', insightId: search.id, until: T2 + 60 * MIN } });
    const after = await s.ok<InsightDetail>('GET', `/insights/${search.id}`);
    expect(after.activity.at(-1)).toMatchObject({ type: 'muted', user: 'Olive Owner' });
  });

  it('lets responders triage insights and page manually', async () => {
    const id = cartRoot.id;
    expect((await s.call('POST', `/insights/${id}/resolve`, { cookie: viewer })).statusCode).toBe(403);
    expect((await s.ok<Insight>('POST', `/insights/${id}/feedback`, { body: { value: 'not_useful' }, cookie: responder.cookie })).feedback).toBe('not_useful');
    expect((await s.ok<Insight>('POST', `/insights/${id}/dismiss`, { cookie: responder.cookie })).status).toBe('dismissed');
    expect((await s.ok<Insight>('POST', `/insights/${id}/reopen`, { cookie: responder.cookie })).status).toBe('open');
    expect((await s.call('POST', `/insights/${id}/feedback`, { body: { value: 'meh' } })).statusCode).toBe(400);
    expect((await s.call('POST', `/insights/${id}/page`, { body: {}, cookie: responder.cookie })).statusCode).toBe(400);
    const page = await s.ok<{ alertId: number; serviceName: string }>('POST', `/insights/${id}/page`, { body: { oncallServiceId: paymentsOncall.id, message: 'Can you take a look?' }, cookie: responder.cookie });
    expect(page.serviceName).toBe('Payments On-call');
    const alert = await s.ok<{ details: string; serviceId: string }>('GET', `/alerts/${page.alertId}`);
    expect(alert.serviceId).toBe(paymentsOncall.id);
    expect(alert.details).toContain('Note from Rita: Can you take a look?');
    const d = await s.ok<InsightDetail>('GET', `/insights/${id}`);
    expect(d.activity.map((a) => a.type)).toEqual(expect.arrayContaining(['detected', 'page_failed', 'feedback', 'dismissed', 'reopened', 'paged']));
    expect(d.feedback).toBe('not_useful');
    const series = await s.ok<{ points: Array<[number, number | null]>; unit: string }>('GET', `/insights/${id}/series`);
    expect(cartRoot.kind).toBe('error_issue');
    expect(series.unit).toBe('count');
    expect(series.points.length).toBeGreaterThan(10);
    expect((await s.call('GET', '/insights/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    const summary = await s.ok<{ open: number; stories: unknown[] }>('GET', '/insights/summary', { cookie: viewer });
    expect(summary.open).toBeGreaterThan(0);
  });

  it('resolves the page when the anomaly is over', async () => {
    const stats = await runDetection(s.opsvorn.ctx, { now: T2, rca: false });
    expect(stats.resolved).toBeGreaterThan(0);
    const d = await s.ok<InsightDetail>('GET', `/insights/${checkoutRoot.id}`);
    expect(d).toMatchObject({ status: 'resolved', active: false });
    expect(d.alert?.status).toBe('resolved');
    expect(d.activity.at(-1)?.message).toBe(`Alert #${checkoutRoot.alertId} resolved: the anomaly is over`);
    expect((await s.call('POST', `/insights/${checkoutRoot.id}/reopen`)).statusCode).toBe(400);
  });

  it('stores settings and applies retention', async () => {
    expect(await s.ok<InsightSettings>('GET', '/insights/settings', { cookie: viewer })).toEqual({ retentionDays: 30, eventsRetentionDays: 90, resolveAfterMinutes: 10, autoDeployEvents: true });
    expect((await s.call('PUT', '/insights/settings', { body: { retentionDays: 7 }, cookie: responder.cookie })).statusCode).toBe(403);
    expect((await s.call('PUT', '/insights/settings', { body: { retentionDays: 0 } })).statusCode).toBe(400);
    expect(await s.ok<InsightSettings>('PUT', '/insights/settings', { body: { retentionDays: 7 } })).toMatchObject({ retentionDays: 7, eventsRetentionDays: 90 });
    const removed = await applyInsightRetention(s.opsvorn.ctx, Date.now() + 8 * 24 * 60 * MIN);
    expect(removed.insights).toBeGreaterThan(0);
    expect((await s.call('GET', `/insights/${checkoutRoot.id}`)).statusCode).toBe(404);
  });
});
