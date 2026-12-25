// Catalog REST API: entity CRUD and permissions, search and export, related entities, scorecards and
// rules, definition import, paging the owner, gaps and the create-service action.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CatalogGaps, CatalogListResponse, CreateServiceResult, DefinitionImportResult, EntityDetail, EntityScorecard, RulePreview, ScorecardRule, ScorecardsOverview } from '../src/shared/catalog';
import { writeLogs } from '../src/telemetry/logs/store';
import { bootApm, type Session } from './apm-fixtures';
import { HOUR, MIN, writeTraffic } from './insights-fixtures';

let s: Session;
let viewer: string;
let responder: { id: string; cookie: string };
let paymentsOncall: { id: string };

const list = (q: string, extra = '') => s.ok<CatalogListResponse>('GET', `/catalog/entities?q=${encodeURIComponent(q)}${extra}`);
const names = (r: CatalogListResponse) => r.entities.map((e) => e.ref);

beforeAll(async () => {
  s = await bootApm();
  viewer = (await s.addUser('Vera', 'viewer')).cookie;
  responder = await s.addUser('Rita', 'responder');
  const policy = await s.ok<{ id: string }>('POST', '/escalation-policies', { body: { name: 'Payments policy', steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: responder.id }] }] } });
  paymentsOncall = await s.ok('POST', '/services', { body: { name: 'Payments On-call', escalationPolicyId: policy.id } });
  await s.ok('POST', '/services', { body: { name: 'Legacy Billing' } });
  // checkout only exists in traces and calls payments.
  const now = Date.now();
  await writeTraffic(s.opsvorn.ctx, { service: 'checkout', from: now - 20 * MIN, to: now - MIN, perMinute: 5, downstream: { service: 'payments', name: 'POST /charge' } });
  // Opsvorn records its own checks, CI runs and robots as traces and logs as well.
  for (const service of ['opsvorn-synthetics', 'ci:acme/web', 'rpa:payouts']) await writeTraffic(s.opsvorn.ctx, { service, from: now - 5 * MIN, to: now - MIN, perMinute: 1 });
  await writeLogs(s.opsvorn.ctx, [{ timestamp: now - MIN, service: 'opsvorn', source: 'opsvorn-audit', status: 'info', message: 'signed in', attributes: {}, tags: {} }]);
}, 60_000);

afterAll(async () => {
  await s?.opsvorn.close();
});

describe('entities', () => {
  it('creates, reads, updates and deletes entities with permissions', async () => {
    expect((await s.call('POST', '/catalog/entities', { body: { kind: 'team', name: 'payments-team', title: 'Payments Team' } })).statusCode).toBe(201);
    expect((await s.call('POST', '/catalog/entities', { body: { kind: 'system', name: 'shop', owner: 'commerce', description: 'The web shop' } })).statusCode).toBe(201);
    const created = await s.call('POST', '/catalog/entities', {
      cookie: responder.cookie,
      body: {
        kind: 'service',
        name: 'payments',
        title: 'Payments',
        description: 'Charges cards',
        owner: 'payments-team',
        tier: 'critical',
        lifecycle: 'production',
        system: 'system:shop',
        languages: ['Go', 'go'],
        tags: ['pci', 'pci', 'env:prod'],
        oncallServiceId: paymentsOncall.id,
        repoUrl: 'https://github.com/acme/payments',
        relations: [
          { type: 'dependsOn', target: 'ledger' },
          { type: 'providesApi', target: 'payments-api' },
          { type: 'dependsOn', target: 'datastore:payments-db' },
          { type: 'dependsOn', target: 'service:ledger' },
        ],
      },
    });
    expect(created.statusCode).toBe(201);
    const payments = created.json<EntityDetail>();
    expect(payments).toMatchObject({
      ref: 'service:payments',
      system: 'shop',
      languages: ['go'],
      tags: ['pci', 'env:prod'],
      managedBy: 'ui',
      oncallServiceName: 'Payments On-call',
      oncallInferred: false,
      relations: [
        { type: 'dependsOn', target: 'service:ledger' },
        { type: 'providesApi', target: 'api:payments-api' },
        { type: 'dependsOn', target: 'datastore:payments-db' },
      ],
      oncallNow: { serviceName: 'Payments On-call', policyName: 'Payments policy', openAlerts: 0 },
    });
    expect(payments.sources).toEqual(expect.arrayContaining(['definition', 'oncall']));
    // Services share their ownership with service definitions (insights, paging).
    expect(await s.ok('GET', '/service-definitions/payments')).toMatchObject({ team: 'payments-team', tier: 'critical', oncallServiceId: paymentsOncall.id });

    expect((await s.call('POST', '/catalog/entities', { body: { kind: 'service', name: 'payments' } })).statusCode).toBe(409);
    expect((await s.call('POST', '/catalog/entities', { body: { kind: 'service', name: 'nope' }, cookie: viewer })).statusCode).toBe(403);
    expect((await s.call('POST', '/catalog/entities', { body: { kind: 'widget', name: 'nope' } })).statusCode).toBe(400);
    expect((await s.call('POST', '/catalog/entities', { body: { kind: 'service', name: '/nope' } })).statusCode).toBe(400);

    const patched = await s.ok<EntityDetail>('PATCH', '/catalog/entities/service/payments', { cookie: responder.cookie, body: { tier: null, description: null, repoUrl: '', runbookUrl: 'https://runbooks.acme.io/payments' } });
    expect(patched).toMatchObject({ tier: null, description: '', repoUrl: null, runbookUrl: 'https://runbooks.acme.io/payments', owner: 'payments-team' });
    for (const body of [{ docsUrl: 'javascript:alert(1)' }, { tier: 'tier-9000' }, { tier: '' }, { oncallServiceId: '00000000-0000-4000-8000-000000000000' }, { relations: [{ type: 'likes', target: 'x' }] }]) {
      expect((await s.call('PATCH', '/catalog/entities/service/payments', { body })).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await s.call('PATCH', '/catalog/entities/service/payments', { body: { tier: 'high' }, cookie: viewer })).statusCode).toBe(403);
    expect((await s.call('GET', '/catalog/entities/service/payments', { cookie: viewer })).statusCode).toBe(200);
    expect((await s.call('GET', '/catalog/entities/widget/payments')).statusCode).toBe(404);
    expect((await s.call('GET', '/catalog/entities/service/nope')).statusCode).toBe(404);
    expect((await s.call('PATCH', '/catalog/entities/service/nope', { body: { tier: 'high' } })).statusCode).toBe(404);

    // Restore the tier for the scorecard tests.
    await s.ok('PATCH', '/catalog/entities/service/payments', { body: { tier: 'critical' } });

    await s.ok('POST', '/catalog/entities', { body: { kind: 'queue', name: 'scratch-queue' } });
    expect((await s.call('DELETE', '/catalog/entities/queue/scratch-queue', { cookie: viewer })).statusCode).toBe(403);
    expect((await s.call('DELETE', '/catalog/entities/queue/scratch-queue', { cookie: responder.cookie })).statusCode).toBe(204);
    expect((await s.call('GET', '/catalog/entities/queue/scratch-queue')).statusCode).toBe(404);
    // Telemetry-only services have nothing to delete.
    expect((await s.call('DELETE', '/catalog/entities/service/checkout')).statusCode).toBe(400);
  });

  it('merges telemetry into the catalog and infers on-call by name', async () => {
    const checkout = await s.ok<EntityDetail>('GET', '/catalog/entities/service/checkout');
    expect(checkout).toMatchObject({ managedBy: null, owner: null, sources: ['apm'] });
    // An on-call service named like a catalog service is linked to it.
    const oncall = await s.ok<{ id: string }>('POST', '/services', { body: { name: 'Checkout' } });
    const linked = await s.ok<EntityDetail>('GET', '/catalog/entities/service/checkout');
    expect(linked).toMatchObject({ oncallServiceId: oncall.id, oncallInferred: true });
    // The inferred link is not written into exported definitions.
    const yaml = (await s.call('GET', '/catalog/entities/service/checkout/definition')).body;
    expect(yaml).not.toContain('oncall-service');
    await s.ok('DELETE', `/services/${oncall.id}`);
    expect((await s.ok<EntityDetail>('GET', '/catalog/entities/service/checkout')).oncallServiceId).toBeNull();
  });

  it("leaves Opsvorn's own checks, CI runs and robots out, unless someone defines them", async () => {
    await s.ok('POST', '/catalog/scorecards/evaluate');
    const own = ['service:opsvorn-synthetics', 'service:ci:acme/web', 'service:rpa:payouts', 'service:opsvorn'];
    const all = names(await s.ok<CatalogListResponse>('GET', '/catalog/entities?limit=200'));
    expect(all).toContain('service:checkout');
    expect(all.filter((ref) => own.includes(ref))).toEqual([]);

    await s.ok('POST', '/catalog/entities', { body: { kind: 'service', name: 'ci:acme/web', owner: 'payments-team' } });
    expect(names(await list('ci:acme/web'))).toEqual(['service:ci:acme/web']);
    await s.call('DELETE', `/catalog/entities/service/${encodeURIComponent('ci:acme/web')}`);
  });

  it('lists related entities in both directions', async () => {
    const payments = await s.ok<EntityDetail>('GET', '/catalog/entities/service/payments');
    const rel = (d: EntityDetail) => d.related.map((r) => `${r.direction} ${r.relation} ${r.ref}${r.inCatalog ? '' : ' (missing)'}`);
    expect(rel(payments)).toEqual(
      expect.arrayContaining(['out partOf system:shop', 'out ownedBy team:payments-team', 'out dependsOn service:ledger (missing)', 'out providesApi api:payments-api (missing)']),
    );
    expect(rel(await s.ok('GET', '/catalog/entities/system/shop'))).toContain('in partOf service:payments');
    expect(rel(await s.ok('GET', '/catalog/entities/team/payments-team'))).toContain('in ownedBy service:payments');
  });

  it('exports definitions as Backstage and Datadog YAML', async () => {
    const backstage = await s.call('GET', '/catalog/entities/service/payments/definition');
    expect(backstage.headers['content-type']).toContain('text/yaml');
    expect(backstage.body).toContain('kind: Component');
    expect(backstage.body).toContain('owner: group:payments-team');
    expect(backstage.body).toContain('opsvorn.com/oncall-service: Payments On-call');
    const datadog = await s.call('GET', '/catalog/entities/service/payments/definition?format=datadog');
    expect(datadog.body).toContain('apiVersion: v3');
    expect(datadog.body).toContain('- system:shop');
    expect((await s.call('GET', '/catalog/entities/team/payments-team/definition?format=datadog')).statusCode).toBe(400);
    expect((await s.call('GET', '/catalog/entities/team/payments-team/definition')).body).toContain('kind: Group');
  });

  it('serves health, graph and changes', async () => {
    const health = await s.ok('GET', '/catalog/entities/service/checkout/health');
    expect(health.apm.totals.requests).toBeGreaterThan(0);
    expect(health.apm.requests.length).toBeGreaterThan(0);
    const graph = await s.ok('GET', '/catalog/entities/service/payments/graph?depth=2');
    expect(graph.root).toBe('service:payments');
    const edge = (a: string, b: string) => graph.edges.find((e: { source: string; target: string }) => e.source === a && e.target === b);
    expect(edge('service:checkout', 'service:payments')).toMatchObject({ observed: true, declared: false });
    expect(edge('service:payments', 'datastore:payments-db')).toMatchObject({ observed: false, declared: true });
    expect((await s.call('GET', '/catalog/entities/service/payments/graph?depth=9')).statusCode).toBe(400);
    expect(await s.ok('GET', '/catalog/entities/service/payments/changes')).toMatchObject({ events: [], versions: [] });
    expect((await s.call('GET', '/catalog/entities/service/payments/health?from=10&to=5')).statusCode).toBe(400);
  });
});

describe('search', () => {
  it('filters, sorts, pages and counts', async () => {
    await s.ok('POST', '/catalog/entities', { body: { kind: 'service', name: 'search', owner: 'discovery', tier: 'low', languages: ['python'], tags: ['env:staging'] } });
    await s.ok('POST', '/catalog/entities', { body: { kind: 'datastore', name: 'payments-db', owner: 'payments-team', type: 'postgres' } });

    expect(names(await list('owner:payments-team'))).toEqual(['service:payments', 'datastore:payments-db']);
    expect(names(await list('owner:payments-* kind:service'))).toEqual(['service:payments']);
    expect(names(await list('-tier:critical kind:service'))).toEqual(['service:checkout', 'service:search']);
    expect(names(await list('has:oncall'))).toEqual(['service:payments']);
    expect(names(await list('missing:owner kind:service'))).toEqual(['service:checkout']);
    // payments serves checkout's downstream calls, so both send traces.
    expect(names(await list('source:apm'))).toEqual(['service:checkout', 'service:payments']);
    expect(names(await list('lang:python'))).toEqual(['service:search']);
    expect(names(await list('tag:env'))).toEqual(['service:payments', 'service:search']);
    expect(names(await list('tag:env:prod'))).toEqual(['service:payments']);
    expect(names(await list('managed:none'))).toEqual(['service:checkout']);
    expect(names(await list('"the web shop"'))).toEqual(['system:shop']);
    expect(names(await list('system:shop'))).toEqual(['service:payments']);
    expect(names(await list('type:postgres'))).toEqual(['datastore:payments-db']);

    const all = await list('', '&kind=service&sort=-name&limit=2&offset=1');
    expect(all.total).toBe(3);
    expect(names(all)).toEqual(['service:payments', 'service:checkout']);
    // Kind counts ignore the kind filter so the tabs stay useful.
    expect(all.kinds).toMatchObject({ service: 3, system: 1, team: 1, datastore: 1 });
    const facets = (await list('kind:service')).facets;
    expect(facets.owner).toEqual([
      { value: 'discovery', count: 1 },
      { value: 'payments-team', count: 1 },
    ]);
    expect(facets.source).toEqual(expect.arrayContaining([{ value: 'apm', count: 2 }]));

    expect((await s.call('GET', '/catalog/entities?sort=color')).statusCode).toBe(400);
    expect((await s.call('GET', '/catalog/entities?kind=widget')).statusCode).toBe(400);
    expect((await s.call('GET', '/catalog/entities', { cookie: null })).statusCode).toBe(401);
  });

  it('exports CSV', async () => {
    const res = await s.call('GET', `/catalog/export.csv?q=${encodeURIComponent('kind:service')}`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('opsvorn-catalog.csv');
    const lines = res.body.trim().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^ref,kind,name,/);
    expect(lines.find((l) => l.startsWith('service:payments,service,payments,'))).toContain('payments-team');
  });
});

describe('scorecards', () => {
  it('scores entities with built-in rules and explains failures', async () => {
    const rules = await s.ok<{ rules: ScorecardRule[] }>('GET', '/catalog/rules', { cookie: viewer });
    expect(rules.rules.filter((r) => r.builtin)).toHaveLength(14);
    expect((await s.call('POST', '/catalog/scorecards/evaluate', { cookie: viewer })).statusCode).toBe(403);
    const run = await s.ok<{ entities: number; results: number }>('POST', '/catalog/scorecards/evaluate', { cookie: responder.cookie });
    expect(run.entities).toBeGreaterThanOrEqual(6);

    const card = await s.ok<EntityScorecard>('GET', '/catalog/entities/service/payments/scorecard');
    const outcome = (key: string) => card.rules.find((r) => r.key === key);
    expect(outcome('has-owner')).toMatchObject({ outcome: 'pass', improve: null });
    expect(outcome('has-oncall')?.outcome).toBe('pass');
    expect(outcome('has-runbook')?.outcome).toBe('pass');
    expect(outcome('has-slo')).toMatchObject({ outcome: 'fail', message: 'slos.count is 0', improve: { label: 'Create an SLO', href: '/slos' } });
    expect(outcome('paging-monitors')?.improve?.href).toContain(`/monitors/new?type=apm&def=`);
    expect(outcome('paging-monitors')?.improve?.href).toContain(`serviceId=${paymentsOncall.id}`);
    expect(card.score).toMatchObject({ level: 1 });
    expect(card.facts).toMatchObject({ owner: 'payments-team', oncall: { service: 'Payments On-call', people: 1 } });
    expect(card.history).toHaveLength(1);
    // Rules only apply to their kinds: teams have no rules, systems only ownership and docs.
    expect((await s.ok<EntityScorecard>('GET', '/catalog/entities/team/payments-team/scorecard')).rules).toEqual([]);
    expect((await s.ok<EntityScorecard>('GET', '/catalog/entities/system/shop/scorecard')).rules.map((r) => r.key)).toEqual(['has-owner', 'has-docs']);

    const checkout = (await list('kind:service')).entities.find((e) => e.ref === 'service:checkout')!;
    expect(checkout.score?.level).toBe(0);
    expect(checkout.health?.requests).toBeGreaterThan(0);
    expect(names(await list('level:bronze kind:service'))).toEqual(['service:payments']);
  });

  it('manages custom rules', async () => {
    const body = { name: 'Critical services have runbooks', scorecard: 'Production readiness', level: 1, expression: 'tier != "critical" or has(runbook)', kinds: ['service'] };
    expect((await s.call('POST', '/catalog/rules', { body, cookie: responder.cookie })).statusCode).toBe(403);
    const created = await s.call('POST', '/catalog/rules', { body });
    expect(created.statusCode).toBe(201);
    const rule = created.json<ScorecardRule>();
    expect(rule).toMatchObject({ key: 'critical-services-have-runbooks', builtin: false, enabled: true });
    const twin = (await s.call('POST', '/catalog/rules', { body })).json<ScorecardRule>();
    expect(twin.key).toBe('critical-services-have-runbooks-2');

    const bad = await s.call('POST', '/catalog/rules', { body: { ...body, expression: 'tier ==' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('Invalid expression: Unexpected end of expression');
    const unknown = await s.call('POST', '/catalog/rules', { body: { ...body, expression: 'monitors.pages > 0' } });
    expect(unknown.json().error).toContain('Unknown fact: monitors.pages');

    const preview = await s.ok<RulePreview>('POST', '/catalog/scorecards/preview', { cookie: viewer, body: { expression: 'has(owner)', kinds: ['service'] } });
    expect(preview).toMatchObject({ validation: { ok: true }, pass: 2, fail: 1, error: 0 });
    expect(preview.sample[0]).toEqual({ ref: 'service:checkout', outcome: 'fail', message: 'owner is none' });
    expect((await s.ok<RulePreview>('POST', '/catalog/scorecards/preview', { body: { expression: 'has(' } })).validation).toMatchObject({ ok: false, position: 4 });

    const disabled = await s.ok<ScorecardRule>('PATCH', `/catalog/rules/${rule.id}`, { body: { enabled: false } });
    expect(disabled.enabled).toBe(false);
    const builtin = (await s.ok<{ rules: ScorecardRule[] }>('GET', '/catalog/rules')).rules.find((r) => r.key === 'has-owner')!;
    expect((await s.call('DELETE', `/catalog/rules/${builtin.id}`)).statusCode).toBe(400);
    expect((await s.call('DELETE', `/catalog/rules/${rule.id}`)).statusCode).toBe(204);
    expect((await s.call('DELETE', `/catalog/rules/${rule.id}`)).statusCode).toBe(404);
    expect((await s.call('DELETE', `/catalog/rules/${twin.id}`)).statusCode).toBe(204);
  });

  it('rolls scores up by team with a trend', async () => {
    const o = await s.ok<ScorecardsOverview>('GET', '/catalog/scorecards?days=7');
    expect(o.scorecards).toEqual(['Production readiness', 'Observability best practices', 'Ownership & documentation']);
    expect(o.levels.reduce((a, b) => a + b, 0)).toBe(o.entities.length);
    expect(o.teams.find((t) => t.owner === 'payments-team')).toMatchObject({ entities: 2 });
    expect(o.trend.length).toBeGreaterThanOrEqual(1);
    expect(o.evaluatedAt).not.toBeNull();
  });
});

describe('definitions import', () => {
  const yaml = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: ledger
  description: Double-entry bookkeeping
  annotations:
    opsvorn.com/oncall-service: payments on-call
spec:
  type: service
  lifecycle: production
  owner: group:default/payments-team
  system: shop
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: payments-api
spec:
  type: openapi
  owner: payments-team
  definition: "openapi: 3.0.0"
`;

  it('previews, imports and re-imports definitions', async () => {
    const dry = await s.ok<DefinitionImportResult>('POST', '/catalog/definitions', { cookie: responder.cookie, body: { content: yaml, dryRun: true } });
    expect(dry.items.map((i) => `${i.action} ${i.ref}`)).toEqual(['create service:ledger', 'create api:payments-api']);
    expect((await s.call('GET', '/catalog/entities/api/payments-api')).statusCode).toBe(404);

    const res = await s.ok<DefinitionImportResult>('POST', '/catalog/definitions', { body: { content: yaml } });
    expect(res.dryRun).toBe(false);
    expect(await s.ok<EntityDetail>('GET', '/catalog/entities/service/ledger')).toMatchObject({ managedBy: 'api', owner: 'payments-team', system: 'shop', oncallServiceId: paymentsOncall.id });
    // payments now points at catalog entities.
    const related = (await s.ok<EntityDetail>('GET', '/catalog/entities/service/payments')).related.filter((r) => r.direction === 'out' && r.relation !== 'ownedBy');
    expect(related.every((r) => r.ref === 'system:shop' || r.inCatalog)).toBe(true);

    // Fields a document leaves out are kept.
    await s.ok('PATCH', '/catalog/entities/service/ledger', { body: { tier: 'high', description: 'Edited here' } });
    const again = await s.ok<DefinitionImportResult>('POST', '/catalog/definitions', { body: { content: yaml } });
    expect(again.items.map((i) => `${i.action} ${i.ref} ${i.changes.join(',')}`)).toEqual(['update service:ledger description', 'unchanged api:payments-api ']);
    expect(await s.ok<EntityDetail>('GET', '/catalog/entities/service/ledger')).toMatchObject({ tier: 'high', description: 'Double-entry bookkeeping' });

    // Plain text bodies work too (curl --data-binary @catalog-info.yaml).
    const text = await s.opsvorn.app.inject({ method: 'POST', url: '/api/v1/catalog/definitions', payload: 'kind: queue\nname: ledger-events\nowner: payments-team', headers: { cookie: s.cookie, 'content-type': 'text/plain' } });
    expect(text.statusCode).toBe(200);
    expect(text.json<DefinitionImportResult>().items).toMatchObject([{ ref: 'queue:ledger-events', action: 'create', format: 'opsvorn' }]);

    const broken = await s.ok<DefinitionImportResult>('POST', '/catalog/definitions', { body: { content: 'kind: [' } });
    expect(broken.items).toEqual([]);
    expect(broken.errors).toHaveLength(1);
    expect((await s.call('POST', '/catalog/definitions', { cookie: viewer, body: { content: yaml } })).statusCode).toBe(403);
  });
});

describe('paging and actions', () => {
  it('pages the on-call owner of an entity once per open alert', async () => {
    const first = await s.ok<{ alertId: number; created: boolean; serviceName: string }>('POST', '/catalog/entities/service/payments/page', {
      cookie: responder.cookie,
      body: { summary: 'Card charges failing for EU customers' },
    });
    expect(first).toMatchObject({ created: true, serviceName: 'Payments On-call' });
    const second = await s.ok<{ alertId: number; created: boolean }>('POST', '/catalog/entities/service/payments/page', { body: {} });
    expect(second).toEqual(expect.objectContaining({ created: false, alertId: first.alertId }));
    const alert = await s.ok('GET', `/alerts/${first.alertId}`);
    expect(alert).toMatchObject({ summary: 'Card charges failing for EU customers', source: 'catalog' });
    expect((await s.ok<EntityDetail>('GET', '/catalog/entities/service/payments')).oncallNow?.openAlerts).toBe(1);
    expect((await s.call('POST', '/catalog/entities/service/payments/page', { cookie: viewer, body: {} })).statusCode).toBe(403);
    expect((await s.call('POST', '/catalog/entities/service/search/page', { body: {} })).statusCode).toBe(400);
  });

  it('finds gaps: unowned, unpaged, orphaned, silent and drift', async () => {
    // Declaring checkout without its call to payments is drift.
    await s.ok('PATCH', '/catalog/entities/service/checkout', { body: { owner: 'web' } });
    const gaps = await s.ok<CatalogGaps>('GET', '/catalog/gaps', { cookie: viewer });
    expect(gaps.unowned).toEqual([]);
    expect(gaps.noOncall.map((g) => g.ref)).toEqual(expect.arrayContaining(['service:search', 'datastore:payments-db', 'service:checkout']));
    // Payments On-call is mapped; the setup's Default service and Legacy Billing are not.
    expect(gaps.orphanOncall.map((g) => g.name).sort()).toEqual(['Default service', 'Legacy Billing']);
    expect(gaps.silent.map((g) => g.ref)).toEqual(expect.arrayContaining(['service:search', 'service:ledger']));
    expect(gaps.silent.map((g) => g.ref)).not.toContain('service:checkout');
    expect(gaps.silent.map((g) => g.ref)).not.toContain('service:payments');
    expect(gaps.drift).toEqual(expect.arrayContaining([expect.objectContaining({ source: 'service:checkout', target: 'service:payments', kind: 'undeclared' })]));
    expect(gaps.conflicts).toEqual([]);

    await s.ok('PATCH', '/catalog/entities/service/checkout', { body: { owner: null } });
    expect((await s.ok<CatalogGaps>('GET', '/catalog/gaps')).unowned.map((g) => g.ref)).toEqual(['service:checkout']);
  });

  it('flags a defined service that stopped sending traces as silent once evaluated', async () => {
    const end = Date.now() - 8 * 24 * HOUR;
    await writeTraffic(s.opsvorn.ctx, { service: 'inventory', from: end - 10 * MIN, to: end, perMinute: 2 });
    await s.ok('POST', '/catalog/entities', { body: { kind: 'service', name: 'inventory', owner: 'commerce' } });
    const silent = async () => (await s.ok<CatalogGaps>('GET', '/catalog/gaps')).silent.map((g) => g.ref);
    // Seen in traces once, and not evaluated yet: not known to be silent.
    expect(await silent()).not.toContain('service:inventory');
    await s.ok('POST', '/catalog/scorecards/evaluate');
    const after = await silent();
    expect(after).toContain('service:inventory');
    expect(after).not.toContain('service:checkout');
  });

  it('creates a service with on-call routing and starter monitors', async () => {
    const body = {
      name: 'orders',
      title: 'Orders',
      owner: 'commerce',
      tier: 'high',
      language: 'TypeScript',
      runbookUrl: 'https://runbooks.acme.io/orders',
      repoUrl: '',
      oncall: { mode: 'new', targets: [{ type: 'user', id: responder.id }] },
      monitors: { latencyP95Ms: 800, errorRatePct: 2 },
    };
    expect((await s.call('POST', '/catalog/actions/create-service', { cookie: responder.cookie, body })).statusCode).toBe(403);
    const res = await s.call('POST', '/catalog/actions/create-service', { body });
    expect(res.statusCode).toBe(201);
    const created = res.json<CreateServiceResult>();
    expect(created.ref).toBe('service:orders');
    expect(created.oncallServiceId).toBeTruthy();
    expect(created.escalationPolicyId).toBeTruthy();
    expect(created.monitorIds).toHaveLength(2);
    expect(created.definition).toContain('name: orders');
    const monitor = await s.ok('GET', `/monitors/${created.monitorIds[0]}`);
    expect(monitor).toMatchObject({ type: 'apm', serviceId: created.oncallServiceId, tags: ['service:orders', 'team:commerce'] });
    expect(await s.ok<EntityDetail>('GET', '/catalog/entities/service/orders')).toMatchObject({ owner: 'commerce', tier: 'high', languages: ['typescript'], repoUrl: null, oncallServiceId: created.oncallServiceId });

    expect((await s.call('POST', '/catalog/actions/create-service', { body })).statusCode).toBe(400);
    const existing = await s.call('POST', '/catalog/actions/create-service', { cookie: responder.cookie, body: { name: 'refunds', oncall: { mode: 'existing', serviceId: paymentsOncall.id } } });
    expect(existing.statusCode).toBe(201);
    expect(existing.json<CreateServiceResult>()).toMatchObject({ oncallServiceId: paymentsOncall.id, monitorIds: [] });
    expect((await s.call('POST', '/catalog/actions/create-service', { body: { name: 'x', oncall: { mode: 'existing', serviceId: '00000000-0000-4000-8000-000000000000' } } })).statusCode).toBe(400);
  });
});
