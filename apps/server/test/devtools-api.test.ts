// Opsvorn API for the dev tools pillar: roles, secrets never returned, rotation, deliveries, settings
// validation, source links, flag changes, the change timeline and change events (through a test sink).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CiTestDetail, CiTestSummary, Deployment, DevtoolsDelivery, DevtoolsFacets, DevtoolsIntegration, DevtoolsIntegrationCreated, FlagChange, TimelineItem } from '../src/shared/devtools';
import { setChangeEventSink, type ChangeEventInput } from '../src/telemetry/intake/changes';
import { storeChangeEvents } from '../src/telemetry/insights/events';
import { writeSpans } from '../src/telemetry/traces/store';
import { connect, deliver, fixture, HOUR, iso, shaOf, type Connected } from './devtools-helpers';
import { bootIntake, type Harness, type Json } from './intake-helpers';

let h: Harness;
let viewer: string;
let responder: string;
const captured: ChangeEventInput[] = [];
const NOW = Date.now();

beforeAll(async () => {
  h = await bootIntake();
  setChangeEventSink(async (ctx, events) => {
    captured.push(...events);
    await storeChangeEvents(ctx, events);
  });
  viewer = (await h.addUser('Vera', 'viewer')).cookie;
  responder = (await h.addUser('Rex', 'responder')).cookie;
});
afterAll(async () => {
  setChangeEventSink(storeChangeEvents);
  await h?.close();
});

const status = async (method: string, path: string, body?: unknown, cookie?: string) => (await h.apiRaw(method, path, body, cookie)).statusCode;
const errorOf = async (method: string, path: string, body?: unknown) => {
  const res = await h.apiRaw(method, path, body);
  return { status: res.statusCode, error: (res.json() as { error?: string }).error ?? '' };
};
const auditEntries = async (entityType: string) =>
  (await h.api<{ entries: Array<{ action: string; entityId: string; meta: Json }> }>('GET', `/audit?entityType=${entityType}`)).entries;
const tokenOf = (url: string) => url.split('/').pop()!;

async function quarantineTarget(): Promise<CiTestSummary> {
  const res = await h.send('POST', '/intake/v1/ci/pipelines', {
    repository_url: 'https://github.com/acme/search',
    pipeline: 'unit',
    run_id: 'q-1',
    sha: shaOf('quarantine'),
    status: 'failed',
    started_at: iso(NOW - HOUR),
    finished_at: iso(NOW - HOUR + 60_000),
    jobs: [{ name: 'test', status: 'failed', tests: [{ suite: 'search', name: 'ranks exact matches first', status: 'fail', duration_ms: 40 }] }],
  });
  expect(res.statusCode, res.body).toBe(202);
  const [test] = await h.api<CiTestSummary[]>('GET', '/ci/tests?repo=acme/search');
  return test!;
}

describe('roles', () => {
  let gh: Connected;
  beforeAll(async () => {
    gh = await connect(h, 'github', { name: 'acme' });
  });

  it('viewers read everything but change nothing', async () => {
    for (const path of ['/devtools/providers', '/devtools/integrations', `/devtools/integrations/${gh.id}`, `/devtools/integrations/${gh.id}/deliveries`, '/devtools/settings', '/devtools/deployments', '/devtools/dora', '/devtools/flags', '/devtools/timeline', '/devtools/facets', '/ci/pipelines', '/ci/runs', '/ci/tests', '/ci/facets']) {
      expect(await status('GET', path, undefined, viewer), path).toBe(200);
    }
    const test = await quarantineTarget();
    const writes: Array<[string, string, unknown]> = [
      ['POST', '/devtools/integrations', { provider: 'gitlab' }],
      ['PATCH', `/devtools/integrations/${gh.id}`, { name: 'x' }],
      ['DELETE', `/devtools/integrations/${gh.id}`, undefined],
      ['POST', `/devtools/integrations/${gh.id}/rotate`, {}],
      ['POST', `/devtools/integrations/${gh.id}/test`, {}],
      ['PUT', '/devtools/settings', { ci: { retentionDays: 10 } }],
      ['POST', `/devtools/deployments/${crypto.randomUUID()}/failure`, { failed: true }],
      ['PATCH', `/ci/tests/${test.id}`, { quarantined: true }],
    ];
    for (const [method, path, body] of writes) expect(await status(method, path, body, viewer), `${method} ${path}`).toBe(403);
    expect(await status('GET', '/devtools/integrations', undefined, '')).toBe(401);
  });

  it('responders can test integrations and quarantine tests but not administer', async () => {
    expect(await status('POST', `/devtools/integrations/${gh.id}/test`, { event: 'push' }, responder)).toBe(200);
    expect(await status('POST', '/devtools/integrations', { provider: 'gitlab' }, responder)).toBe(403);
    expect(await status('POST', `/devtools/integrations/${gh.id}/rotate`, {}, responder)).toBe(403);
    expect(await status('PUT', '/devtools/settings', { ci: { retentionDays: 10 } }, responder)).toBe(403);

    const test = await quarantineTarget();
    const quarantined = await h.api<CiTestSummary>('PATCH', `/ci/tests/${test.id}`, { quarantined: true }, responder);
    expect(quarantined).toMatchObject({ id: test.id, quarantined: true, name: 'ranks exact matches first' });
    expect((await h.api<CiTestDetail>('GET', `/ci/tests/${test.id}`, undefined, viewer)).test.quarantined).toBe(true);
    await h.api('PATCH', `/ci/tests/${test.id}`, { quarantined: false }, responder);
    const actions = (await auditEntries('ci_test')).filter((e) => e.entityId === test.id).map((e) => e.action);
    expect(actions).toEqual(['ci.test.unquarantine', 'ci.test.quarantine']);
    expect(await status('PATCH', `/ci/tests/${test.id}`, { quarantined: 'yes' }, responder)).toBe(400);
    expect(await status('PATCH', `/ci/tests/${crypto.randomUUID()}`, { quarantined: true }, responder)).toBe(404);
  });
});

describe('integrations', () => {
  it('shows the webhook URL and generated secret once, then never again', async () => {
    const created = await h.api<DevtoolsIntegrationCreated>('POST', '/devtools/integrations', { provider: 'gitlab', name: 'gitlab.example.com' });
    expect(created.secret).toMatch(/^[0-9a-f]{48}$/);
    const token = tokenOf(created.webhookUrl);
    expect(created.integration).toMatchObject({ provider: 'gitlab', name: 'gitlab.example.com', hasSecret: true, secretSource: 'opsvorn', enabled: true });
    const listed = await h.api<DevtoolsIntegration[]>('GET', '/devtools/integrations');
    const one = await h.api<DevtoolsIntegration>('GET', `/devtools/integrations/${created.integration.id}`);
    expect(one.webhookUrlMasked).toMatch(/^http:\/\/opsvorn\.test\/webhooks\/gitlab\/vdt_[A-Za-z0-9_-]+•{8}$/);
    expect(token.startsWith(one.webhookUrlMasked.split('/').pop()!.replace(/•+$/, ''))).toBe(true);
    const audit = await auditEntries('devtools_integration');
    for (const text of [JSON.stringify(listed), JSON.stringify(one), JSON.stringify(audit)]) {
      expect(text).not.toContain(created.secret!);
      expect(text).not.toContain(token);
    }
    expect(audit[0]).toMatchObject({ action: 'devtools.integration.create', entityId: created.integration.id, meta: { provider: 'gitlab' } });
  });

  it('rotation issues a new URL and secret and retires the old ones', async () => {
    const gh = await connect(h, 'github', { name: 'rotating' });
    const push = fixture('github', 'push');
    expect((await deliver(h, gh, push, { event: 'push' })).statusCode).toBe(200);

    const rotated = await h.api<DevtoolsIntegrationCreated>('POST', `/devtools/integrations/${gh.id}/rotate`);
    expect(rotated.webhookUrl).not.toBe(gh.webhookUrl);
    expect(rotated.secret).toMatch(/^[0-9a-f]{48}$/);
    expect(rotated.secret).not.toBe(gh.secret);
    const fresh: Connected = { ...gh, path: new URL(rotated.webhookUrl).pathname, webhookUrl: rotated.webhookUrl, secret: rotated.secret };

    expect((await deliver(h, gh, push, { event: 'push' })).statusCode).toBe(404);
    expect((await deliver(h, fresh, push, { event: 'push', secret: gh.secret })).statusCode).toBe(401);
    expect((await deliver(h, fresh, push, { event: 'push' })).statusCode).toBe(200);
    const audit = await auditEntries('devtools_integration');
    expect(audit[0]).toMatchObject({ action: 'devtools.integration.rotate', entityId: gh.id, meta: { secretRotated: true } });
    expect(JSON.stringify(audit)).not.toContain(rotated.secret!);
  });

  it('keeps a pasted secret when rotating the URL', async () => {
    const ld = await connect(h, 'launchdarkly', { secret: 'ld-signing-secret-0042' });
    const rotated = await h.api<DevtoolsIntegrationCreated>('POST', `/devtools/integrations/${ld.id}/rotate`);
    expect(rotated.secret).toBeNull();
    expect(rotated.integration).toMatchObject({ hasSecret: true, secretSource: 'provider' });
    const fresh: Connected = { ...ld, path: new URL(rotated.webhookUrl).pathname };
    const entry = { ...fixture('launchdarkly', 'flag_updateOn'), _id: 'rotate-check', date: NOW - 30 * HOUR };
    expect((await deliver(h, fresh, entry)).statusCode).toBe(200);
  });

  it('updates the name, config and secret, auditing which fields changed but never the secret', async () => {
    const ld = await connect(h, 'launchdarkly', { name: 'LD' });
    expect((await h.api<DevtoolsIntegration>('GET', `/devtools/integrations/${ld.id}`)).hasSecret).toBe(false);
    const updated = await h.api<DevtoolsIntegration>('PATCH', `/devtools/integrations/${ld.id}`, {
      name: 'LaunchDarkly (shop)',
      secret: 'pasted-signing-secret',
      config: { services: [{ match: 'shop', service: 'checkout' }], envRules: [{ match: '^production$', env: 'prod' }], record: { flags: true } },
    });
    expect(updated).toMatchObject({ name: 'LaunchDarkly (shop)', hasSecret: true, secretSource: 'provider' });
    expect(updated.config.services).toEqual([{ match: 'shop', service: 'checkout' }]);
    expect(updated.config.envRules).toEqual([{ match: '^production$', env: 'prod' }]);
    const [entry] = await auditEntries('devtools_integration');
    expect(entry).toMatchObject({ action: 'devtools.integration.update', meta: { fields: ['name', 'secret', 'config'], secret: 'replaced' } });
    expect(JSON.stringify(entry)).not.toContain('pasted-signing-secret');

    const cleared = await h.api<DevtoolsIntegration>('PATCH', `/devtools/integrations/${ld.id}`, { secret: null });
    expect(cleared).toMatchObject({ hasSecret: false, secretSource: 'none' });
    expect((await auditEntries('devtools_integration'))[0]!.meta).toMatchObject({ secret: 'removed' });
  });

  it('validates what it is given', async () => {
    expect(await errorOf('POST', '/devtools/integrations', { provider: 'perforce' })).toMatchObject({ status: 400 });
    expect((await errorOf('POST', '/devtools/integrations', { provider: 'launchdarkly', secret: 'short' })).error).toMatch(/at least 8 characters/);
    expect((await errorOf('POST', '/devtools/integrations', { provider: 'github', config: { envRules: [{ match: '(prod', env: 'prod' }] } })).error).toMatch(/Invalid regular expression/);
    const unknown = crypto.randomUUID();
    for (const [method, path] of [
      ['GET', `/devtools/integrations/${unknown}`],
      ['PATCH', `/devtools/integrations/${unknown}`],
      ['DELETE', `/devtools/integrations/${unknown}`],
      ['POST', `/devtools/integrations/${unknown}/rotate`],
      ['GET', `/devtools/integrations/${unknown}/deliveries`],
    ] as const) {
      expect(await status(method, path, method === 'PATCH' ? { name: 'x' } : undefined), `${method} ${path}`).toBe(404);
    }
    expect(await status('GET', '/devtools/integrations/not-a-uuid')).toBe(400);
  });

  it('lists deliveries newest first, honouring the limit', async () => {
    const gh = await connect(h, 'github', { name: 'deliveries' });
    await deliver(h, gh, fixture('github', 'push'), { event: 'push', deliveryId: 'd-1' });
    await deliver(h, gh, fixture('github', 'ping'), { event: 'ping', deliveryId: 'd-2' });
    await deliver(h, gh, fixture('github', 'push'), { event: 'push', deliveryId: 'd-3', secret: 'wrong-secret-value' });
    const all = await h.api<DevtoolsDelivery[]>('GET', `/devtools/integrations/${gh.id}/deliveries`);
    expect(all.map((d) => [d.deliveryId, d.event, d.outcome, d.status])).toEqual([
      ['d-3', 'push', 'rejected', 401],
      ['d-2', 'ping', 'accepted', 200],
      ['d-1', 'push', 'accepted', 200],
    ]);
    expect(all[2]!.produced).toMatchObject({ commits: 1 });
    expect(all[2]!.bytes).toBeGreaterThan(100);
    expect((await h.api<DevtoolsDelivery[]>('GET', `/devtools/integrations/${gh.id}/deliveries?limit=1`)).map((d) => d.deliveryId)).toEqual(['d-3']);
    expect(await status('GET', `/devtools/integrations/${gh.id}/deliveries?limit=0`)).toBe(400);
    expect(await status('GET', `/devtools/integrations/${gh.id}/deliveries?limit=201`)).toBe(400);
  });

  it('deleting an integration retires its URL', async () => {
    const gh = await connect(h, 'github', { name: 'doomed' });
    expect(await status('DELETE', `/devtools/integrations/${gh.id}`)).toBe(204);
    expect((await deliver(h, gh, fixture('github', 'push'), { event: 'push' })).statusCode).toBe(404);
    expect(await status('GET', `/devtools/integrations/${gh.id}`)).toBe(404);
    expect((await auditEntries('devtools_integration'))[0]).toMatchObject({ action: 'devtools.integration.delete', entityId: gh.id, meta: { provider: 'github', name: 'doomed' } });
  });
});

describe('settings', () => {
  it('returns the defaults and merges partial updates', async () => {
    const before = await h.api<{ dora: Json; ci: Json }>('GET', '/devtools/settings');
    expect(before.ci).toEqual({ retentionDays: 90, maxRunsPerRepo: expect.any(Number), maxTestRunsPerRepo: expect.any(Number), flakyWindowDays: 30 });
    expect(before.dora).toMatchObject({ rollbackWindowHours: 24, alertWindowMinutes: 60 });

    const saved = await h.api<{ dora: Json; ci: Json }>('PUT', '/devtools/settings', {
      dora: { prodEnvs: ['prod', 'live'], alertWindowMinutes: 30, thresholds: { leadTimeHours: { elite: 2, high: 48, medium: 500 } } },
    });
    expect(saved.dora).toMatchObject({ prodEnvs: ['prod', 'live'], alertWindowMinutes: 30, rollbackWindowHours: 24 });
    expect(saved.dora.thresholds.leadTimeHours).toEqual({ elite: 2, high: 48, medium: 500 });
    expect(saved.dora.thresholds.changeFailurePct).toEqual(before.dora.thresholds.changeFailurePct);
    expect(saved.ci).toEqual(before.ci);

    const ci = await h.api<{ dora: Json; ci: Json }>('PUT', '/devtools/settings', { ci: { retentionDays: 30, flakyWindowDays: 14 } });
    expect(ci.ci).toMatchObject({ retentionDays: 30, flakyWindowDays: 14, maxRunsPerRepo: before.ci.maxRunsPerRepo });
    expect(ci.dora).toEqual(saved.dora);
    expect(await h.api('GET', '/devtools/settings', undefined, viewer)).toEqual(ci);
    const [entry] = await auditEntries('settings');
    expect(entry).toMatchObject({ action: 'devtools.settings.update', entityId: 'devtools', meta: { dora: [], ci: ['retentionDays', 'flakyWindowDays'] } });
  });

  it('rejects invalid settings', async () => {
    for (const body of [
      { ci: { maxRunsPerRepo: 1 } },
      { ci: { retentionDays: 0 } },
      { ci: { flakyWindowDays: 91 } },
      { dora: { prodEnvs: [] } },
      { dora: { serviceMap: [{ service: 'checkout', oncallServiceId: 'checkout' }] } },
      { dora: { thresholds: { recoveryHours: { elite: -1, high: 24, medium: 168 } } } },
      { dora: { rollbackWindowHours: 'a day' } },
    ]) {
      expect(await status('PUT', '/devtools/settings', body), JSON.stringify(body)).toBe(400);
    }
  });
});

describe('deployments, flags and the change timeline', () => {
  let ld: Connected;
  let deploymentId: string;
  const SHA = shaOf('api-deploy');

  beforeAll(async () => {
    const res = await h.send('POST', '/intake/v1/deployments', {
      service: 'checkout',
      env: 'prod',
      version: '1.2.0',
      repository_url: 'https://github.com/acme/checkout.git',
      sha: SHA,
      started_at: iso(NOW - 3 * HOUR),
      finished_at: iso(NOW - 3 * HOUR + 120_000),
      status: 'success',
      author: 'ada',
    });
    expect(res.statusCode, res.body).toBe(202);
    deploymentId = (res.json() as { deployments: string[] }).deployments[0]!;
    ld = await connect(h, 'launchdarkly', { secret: 'ld-signing-secret-0099', config: { defaultService: 'checkout', envRules: [{ match: '^production$', env: 'prod' }] } });
    const entry = { ...fixture('launchdarkly', 'flag_updateOn'), _id: 'ld-entry-1', date: NOW - HOUR };
    expect((await deliver(h, ld, entry)).statusCode).toBe(200);
    // The same audit entry delivered again (a new delivery id) is not a second change.
    expect((await deliver(h, ld, entry)).statusCode).toBe(200);
  });

  it('lists flag changes with their resolved service and env', async () => {
    const flags = await h.api<FlagChange[]>('GET', '/devtools/flags?service=checkout');
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ provider: 'launchdarkly', key: 'new-checkout', name: 'New checkout', project: 'shop', env: 'prod', service: 'checkout', action: 'turned on', enabled: true, author: 'Ana Ops', ts: iso(NOW - HOUR) });
    expect(await h.api<FlagChange[]>('GET', '/devtools/flags?env=staging')).toEqual([]);
  });

  it('emits one change event per deployment and flag change', async () => {
    const flagEvents = captured.filter((e) => e.dedupKey === 'flag:ld-entry-1');
    expect(flagEvents).toHaveLength(1);
    expect(flagEvents[0]).toMatchObject({
      timestamp: NOW - HOUR,
      title: 'Ana Ops turned on the flag New checkout in Production',
      service: 'checkout',
      env: 'prod',
      source: 'launchdarkly',
      author: 'Ana Ops',
      url: 'https://app.launchdarkly.com/shop/production/features/new-checkout',
      dedupKey: 'flag:ld-entry-1',
      aggregationKey: 'flag:shop:new-checkout:prod',
      tags: expect.objectContaining({ flag: 'new-checkout', flag_project: 'shop', service: 'checkout', env: 'prod', enabled: 'true' }),
    });
    const deployEvents = captured.filter((e) => e.kind === 'deployment' && e.tags.deployment_id === deploymentId);
    expect(deployEvents.length).toBeGreaterThan(0);
    expect(deployEvents.at(-1)).toMatchObject({
      title: 'Deployed checkout 1.2.0 to prod',
      source: 'api',
      service: 'checkout',
      env: 'prod',
      version: '1.2.0',
      aggregationKey: 'deploy:checkout:prod:1.2.0',
      tags: expect.objectContaining({ deployment_id: deploymentId, repo: 'acme/checkout', sha: SHA, service: 'checkout', env: 'prod', version: '1.2.0' }),
    });
    const events = await h.api<{ events: Array<{ kind: string; source: string }> }>('GET', `/events?service=checkout&from=${NOW - 6 * HOUR}&to=${NOW}`);
    expect(events.events.map((e) => `${e.kind}:${e.source}`).sort()).toEqual(['deployment:api', 'feature_flag:launchdarkly']);
  });

  it('merges deployments and flag changes into one timeline, newest first', async () => {
    const items = await h.api<TimelineItem[]>('GET', '/devtools/timeline?service=checkout');
    expect(items.map((i) => i.type)).toEqual(['flag', 'deployment']);
    expect(items[1]).toMatchObject({ type: 'deployment', deployment: { id: deploymentId, version: '1.2.0' } });
    const list = await h.api<{ deployments: Deployment[]; total: number }>('GET', '/devtools/deployments?service=checkout&repo=acme/checkout');
    expect([list.total, list.deployments[0]!.id]).toEqual([1, deploymentId]);
  });

  it('facets list what was seen', async () => {
    const f = await h.api<DevtoolsFacets>('GET', '/devtools/facets');
    expect(f.services).toContain('checkout');
    expect(f.envs).toContain('prod');
    expect(f.repos).toContain('acme/checkout');
    expect(f.providers).toEqual(expect.arrayContaining(['api', 'launchdarkly']));
  });

  it('resolves source locations from deployments, then from span tags', async () => {
    expect(await h.api('GET', '/devtools/source?service=checkout&env=prod&version=1.2.0')).toEqual({ repositoryUrl: 'https://github.com/acme/checkout', sha: SHA, from: 'deployment' });
    expect(await h.api('GET', `/devtools/source?service=checkout&version=${SHA.slice(0, 7)}`)).toMatchObject({ sha: SHA });
    expect(await status('GET', '/devtools/source?service=checkout&env=staging')).toBe(404);
    expect(await status('GET', '/devtools/source')).toBe(400);

    const spanSha = shaOf('search-span');
    await writeSpans(h.opsvorn.ctx, [
      {
        traceId: 'ab'.repeat(16),
        spanId: 'cd'.repeat(8),
        service: 'search',
        name: 'GET /search',
        kind: 'server',
        startUs: (NOW - HOUR) * 1000,
        durationUs: 20_000,
        status: 'ok',
        env: 'prod',
        version: '7.1.0',
        attributes: {},
        resourceAttributes: { 'vcs.repository.url.full': 'https://gitlab.example.com/acme/search', 'vcs.ref.head.revision': spanSha },
        events: [],
        links: [],
      },
    ]);
    expect(await h.api('GET', '/devtools/source?service=search&version=7.1.0')).toEqual({ repositoryUrl: 'https://gitlab.example.com/acme/search', sha: spanSha, from: 'spans' });
    expect(await status('GET', '/devtools/source?service=search&version=7.2.0')).toBe(404);
  });

  it('maps an unmapped repository to a service: the integration rule and its earlier deployments', async () => {
    const gh = await connect(h, 'github', { name: 'ledger' });
    const at = iso(NOW - 2 * HOUR);
    const payload = JSON.parse(
      JSON.stringify(fixture('github', 'deployment_status'))
        .replaceAll('acme/checkout', 'acme/ledger-svc')
        .replaceAll('"name":"checkout"', '"name":"ledger-svc"')
        .replaceAll('2019-05-15T15:20:53Z', at)
        .replaceAll('2019-05-15T15:20:55Z', at),
    ) as Json;
    expect((await deliver(h, gh, payload, { event: 'deployment_status' })).statusCode).toBe(200);
    expect((await h.api<DevtoolsFacets>('GET', '/devtools/facets')).unmappedRepos.map((u) => u.repo)).toContain('acme/ledger-svc');

    expect(await status('POST', '/devtools/repos/map', { repo: 'acme/ledger-svc', service: 'ledger' }, responder)).toBe(403);
    expect(await status('POST', '/devtools/repos/map', { repo: 'acme/ledger-svc' })).toBe(400);
    expect(await h.api('POST', '/devtools/repos/map', { repo: 'acme/ledger-svc', service: 'ledger' })).toEqual({ deployments: 1, integrations: 1 });

    const list = await h.api<{ deployments: Deployment[]; total: number }>('GET', '/devtools/deployments?service=ledger');
    expect(list.deployments.map((d) => [d.repo, d.env, d.status])).toEqual([['acme/ledger-svc', 'prod', 'success']]);
    expect((await h.api<DevtoolsFacets>('GET', '/devtools/facets')).unmappedRepos.map((u) => u.repo)).not.toContain('acme/ledger-svc');
    const integration = await h.api<DevtoolsIntegration>('GET', `/devtools/integrations/${gh.id}`);
    expect(integration.config.services).toEqual([{ match: 'acme/ledger-svc', service: 'ledger' }]);
    const event = captured.filter((e) => e.kind === 'deployment' && e.tags.deployment_id === list.deployments[0]!.id).at(-1);
    expect(event).toMatchObject({ service: 'ledger', aggregationKey: expect.stringMatching(/^deploy:ledger:prod:/) });
    // Mapping again changes nothing.
    expect(await h.api('POST', '/devtools/repos/map', { repo: 'acme/ledger-svc', service: 'ledger' })).toEqual({ deployments: 0, integrations: 0 });
  });

  it('rejects bad ranges and filters', async () => {
    expect(await errorOf('GET', `/devtools/deployments?from=${NOW}&to=${NOW - 1}`)).toEqual({ status: 400, error: '"from" must be before "to"' });
    expect(await status('GET', '/devtools/deployments?limit=0')).toBe(400);
    expect(await status('GET', '/devtools/deployments?failed=maybe')).toBe(400);
    expect(await status('GET', '/ci/tests?view=broken')).toBe(400);
    expect(await status('POST', `/devtools/deployments/${deploymentId}/failure`, { failed: 'yes' })).toBe(400);
  });
});
