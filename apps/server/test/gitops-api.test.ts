import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { z } from 'zod';
import { registerCloudProvider, unregisterCloudProvider } from '../src/telemetry/cloud/registry';
import { EXAMPLE_COUNTS, EXAMPLE_TOTAL, exampleFiles, type Json } from './gitops-helpers';
import { bootIntake, type Harness } from './intake-helpers';

const CHECKOUT_URL = 'http://127.0.0.1:9/api/health';
const SLACK_HOOK = 'http://127.0.0.1:9/hooks/slack-example';
const env = { CHECKOUT_API_URL: CHECKOUT_URL };

/** The example repository as parsed documents. */
const exampleDocs = (): Json[] => exampleFiles().flatMap((f) => YAML.parseAllDocuments(f.content).map((d) => d.toJSON() as Json));
const without = (docs: Json[], ...drop: string[]) => docs.filter((d) => !drop.includes(`${d.kind}/${d.metadata.name}`));
const errorText = (plan: Json) => (plan.errors as Json[]).map((e) => e.message).join('\n');

describe('config as code: the example repository', () => {
  let h: Harness;
  const monitorId = async (name: string) => ((await h.api<Json[]>('GET', '/monitors')).find((m) => m.name === name) as Json).id as string;

  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('validates offline and lists the secrets and variables the documents need', async () => {
    const res = await h.api('POST', '/gitops/validate', { files: exampleFiles() });
    expect(res.valid).toBe(true);
    expect(res.documents).toBe(EXAMPLE_TOTAL);
    expect(res.kinds).toEqual(EXAMPLE_COUNTS);
    expect(res.secrets).toEqual(['slack/webhookUrl']);
    expect(res.env).toEqual(['CHECKOUT_API_URL']);
  });

  it('refuses to plan until the stored secret and the variable exist', async () => {
    const { plan } = await h.api('POST', '/gitops/plan', { files: exampleFiles(), save: false });
    expect(plan.status).toBe('invalid');
    expect(errorText(plan)).toMatch(/secret "slack" does not exist/);
    expect(errorText(plan)).toMatch(/"CHECKOUT_API_URL" was not provided/);
  });

  it('plans every example as a create, applies the stored plan, then plans no changes', async () => {
    const put = await h.api('PUT', '/gitops/secrets/slack', { data: { webhookUrl: SLACK_HOOK } });
    expect(put).toMatchObject({ secret: { name: 'slack', keys: ['webhookUrl'] }, created: true });

    const { plan } = await h.api('POST', '/gitops/plan', { files: exampleFiles(), env });
    expect(plan.errors).toEqual([]);
    expect(plan.status).toBe('planned');
    expect(plan.summary).toMatchObject({ create: EXAMPLE_TOTAL, update: 0, delete: 0, errors: 0 });
    // Referenced resources come first: the composite after the monitors it combines.
    const order = (plan.changes as Json[]).map((c) => `${c.kind}/${c.name}`);
    expect(order.indexOf('Monitor/checkout-api-degraded')).toBeGreaterThan(order.indexOf('Monitor/checkout-api-latency'));
    expect(order.indexOf('Service/checkout-api')).toBeLessThan(order.indexOf('Monitor/checkout-api-uptime'));
    expect(JSON.stringify(plan)).not.toContain(SLACK_HOOK);

    const applied = (await h.api('POST', `/gitops/plans/${plan.id}/apply`)).plan;
    expect(applied.results.filter((r: Json) => !r.ok)).toEqual([]);
    expect(applied.status).toBe('applied');
    expect(JSON.stringify(applied)).not.toContain(SLACK_HOOK);

    const monitors = await h.api<Json[]>('GET', '/monitors');
    const byName = new Map(monitors.map((m) => [m.name, m]));
    const composite = byName.get('Checkout API degraded')!;
    expect(composite.config.monitors).toEqual([
      { ref: 'a', monitorId: byName.get('Checkout API p99 latency')!.id },
      { ref: 'b', monitorId: byName.get('Checkout API error logs')!.id },
    ]);
    expect(byName.get('Checkout API uptime')!.config.url).toBe(CHECKOUT_URL);
    const channels = await h.api<Json[]>('GET', '/channels');
    expect(channels.find((c) => c.name === 'Ops Slack')?.config.webhookUrl).toBe(SLACK_HOOK);

    const again = (await h.api('POST', '/gitops/plan', { files: exampleFiles(), env, save: false })).plan;
    expect(again.status).toBe('noop');
    expect((again.changes as Json[]).filter((c) => c.action !== 'noop' || c.adopt)).toEqual([]);

    const managed = await h.api('GET', `/gitops/managed?kind=Monitor&id=${composite.id}`);
    expect(managed).toMatchObject({ managed: true, name: 'checkout-api-degraded' });
  });

  it('records which resources use a stored secret and refuses to delete it while in use', async () => {
    const { secrets } = await h.api('GET', '/gitops/secrets');
    const slack = (secrets as Json[]).find((s) => s.name === 'slack')!;
    expect(slack.keys).toEqual(['webhookUrl']);
    expect(slack.usedBy).toEqual([{ kind: 'NotificationChannel', name: 'ops-slack', keys: ['webhookUrl'] }]);
    expect(JSON.stringify(secrets)).not.toContain(SLACK_HOOK);
    const del = await h.apiRaw('DELETE', '/gitops/secrets/slack');
    expect(del.statusCode).toBe(409);
    expect(del.body).toContain('NotificationChannel/ops-slack');
  });

  it('exports managed resources with secret references, never secret values', async () => {
    const res = await h.apiRaw('GET', '/gitops/export?managedOnly=true');
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-opsvorn-documents']).toBe(String(EXAMPLE_TOTAL));
    expect(res.body).not.toContain(SLACK_HOOK);
    const docs = YAML.parseAllDocuments(res.body).map((d) => d.toJSON() as Json);
    const channel = docs.find((d) => d.kind === 'NotificationChannel')!;
    expect(channel.metadata.name).toBe('ops-slack');
    expect(channel.spec.config.webhookUrl).toEqual({ secretRef: { name: 'slack', key: 'webhookUrl' } });
  });

  it('detects changes made outside of code as drift and plans to revert them', async () => {
    const clean = await h.api('POST', '/gitops/drift/check', {});
    expect(clean.result.drifted).toBe(0);

    const id = await monitorId('Checkout API uptime');
    await h.api('PATCH', `/monitors/${id}`, { failureThreshold: 5 });
    const check = await h.api('POST', '/gitops/drift/check', {});
    expect(check.result.drifted).toBe(1);
    const { items } = await h.api('GET', '/gitops/drift');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'Monitor', name: 'checkout-api-uptime', status: 'drifted' });
    expect(items[0].drift).toEqual([expect.objectContaining({ path: 'failureThreshold', before: 2, after: 5 })]);

    const { plan } = await h.api('POST', '/gitops/plan', { files: exampleFiles(), env, save: false });
    const change = (plan.changes as Json[]).find((c) => c.name === 'checkout-api-uptime')!;
    expect(change.action).toBe('update');
    expect(change.diff).toEqual([expect.objectContaining({ path: 'failureThreshold', before: 5, after: 2 })]);
  });

  it('skips a planned change when the resource changed after planning', async () => {
    const docs = exampleDocs();
    docs.find((d) => d.metadata.name === 'checkout-api-uptime')!.spec.failureThreshold = 3;
    const { plan } = await h.api('POST', '/gitops/plan', { documents: docs, env });
    expect(plan.status).toBe('planned');
    expect(plan.summary.update).toBe(1);

    await h.api('PATCH', `/monitors/${await monitorId('Checkout API uptime')}`, { failureThreshold: 4 });
    const out = (await h.api('POST', `/gitops/plans/${plan.id}/apply`)).plan;
    expect(out.status).toBe('failed');
    const item = (out.results as Json[]).find((r) => r.name === 'checkout-api-uptime')!;
    expect(item).toMatchObject({ ok: false, skipped: expect.stringMatching(/Changed since the plan was made/) });
    expect((await h.apiRaw('POST', `/gitops/plans/${plan.id}/apply`)).statusCode).toBe(409);

    const fresh = (await h.api('POST', '/gitops/apply', { documents: docs, env })).plan;
    expect(fresh.status).toBe('applied');
    expect((await h.api<Json[]>('GET', '/monitors')).find((m) => m.name === 'Checkout API uptime')!.failureThreshold).toBe(3);
  });

  it('reports unknown references and invalid specs without changing anything', async () => {
    const before = (await h.api<Json[]>('GET', '/monitors')).length;
    const { plan } = await h.api('POST', '/gitops/apply', {
      documents: [
        { apiVersion: 'opsvorn.com/v1', kind: 'Monitor', metadata: { name: 'orphan' }, spec: { name: 'Orphan', type: 'tcp', service: 'no-such-service', config: { host: '127.0.0.1', port: 9 } } },
        { apiVersion: 'opsvorn.com/v1', kind: 'Monitor', metadata: { name: 'broken' }, spec: { name: 'Broken', type: 'tcp', config: { host: '127.0.0.1', port: 70000 } } },
      ],
    });
    expect(plan.status).toBe('invalid');
    expect(errorText(plan)).toMatch(/service: no Service named "no-such-service"/);
    expect(errorText(plan)).toMatch(/port/);
    expect((await h.api<Json[]>('GET', '/monitors')).length).toBe(before);
  });

  it('prunes removed documents, deleting dependents before what they reference', async () => {
    const docs = without(exampleDocs(), 'Monitor/checkout-api-degraded', 'Monitor/checkout-api-latency', 'MaintenanceWindow/checkout-db-patching');
    const withoutPrune = (await h.api('POST', '/gitops/plan', { documents: docs, env, save: false })).plan;
    expect(withoutPrune.summary.delete).toBe(0);

    const { plan } = await h.api('POST', '/gitops/plan', { documents: docs, env, prune: true, pruneKinds: ['Monitor', 'MaintenanceWindow'], save: false });
    const deletes = (plan.changes as Json[]).filter((c) => c.action === 'delete').map((c) => `${c.kind}/${c.name}`);
    expect(deletes).toEqual(['MaintenanceWindow/checkout-db-patching', 'Monitor/checkout-api-degraded', 'Monitor/checkout-api-latency']);

    const out = (await h.api('POST', '/gitops/apply', { documents: docs, env, prune: true, pruneKinds: ['Monitor', 'MaintenanceWindow'] })).plan;
    expect(out.results.filter((r: Json) => !r.ok)).toEqual([]);
    expect(out.status).toBe('applied');
    const names = (await h.api<Json[]>('GET', '/monitors')).map((m) => m.name);
    expect(names).not.toContain('Checkout API degraded');
    expect(names).not.toContain('Checkout API p99 latency');
    expect(names).toContain('Checkout API error logs');
  });

  it('applies with the permissions of the caller', async () => {
    const viewer = await h.addUser('vera', 'viewer');
    const responder = await h.addUser('rita', 'responder');
    const monitorDoc = { apiVersion: 'opsvorn.com/v1', kind: 'Monitor', metadata: { name: 'rita-port' }, spec: { name: 'Rita port', type: 'tcp', config: { host: '127.0.0.1', port: 9 } } };
    const channelDoc = { apiVersion: 'opsvorn.com/v1', kind: 'NotificationChannel', metadata: { name: 'rita-hook' }, spec: { type: 'webhook', config: { url: 'http://127.0.0.1:9/hook' } } };

    expect((await h.apiRaw('POST', '/gitops/plan', { documents: [monitorDoc], save: false }, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('POST', '/gitops/apply', { documents: [monitorDoc] }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', '/gitops/secrets', undefined, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PUT', '/gitops/secrets/mine', { data: { a: 'b' } }, responder.cookie)).statusCode).toBe(403);

    const denied = (await h.api('POST', '/gitops/apply', { documents: [channelDoc] }, responder.cookie)).plan;
    expect(denied.status).toBe('invalid');
    expect(errorText(denied)).toMatch(/Changing NotificationChannel resources needs the admin role/);
    expect((await h.api<Json[]>('GET', '/channels')).map((c) => c.name)).not.toContain('rita-hook');

    const ok = (await h.api('POST', '/gitops/apply', { documents: [monitorDoc] }, responder.cookie)).plan;
    expect(ok.status).toBe('applied');
    expect(ok.createdByUser).toMatchObject({ id: responder.id });
  });

  it('keeps a history of plans', async () => {
    const { plans } = await h.api('GET', '/gitops/plans?sourceId=manual&limit=50');
    expect(plans.length).toBeGreaterThanOrEqual(5);
    expect(plans.map((p: Json) => p.status)).toEqual(expect.arrayContaining(['applied', 'failed', 'invalid']));
  });
});

describe('config as code: round trip of resources created in the UI', () => {
  let h: Harness;
  const WEBHOOK = 'http://127.0.0.1:9/hooks/payments-alerts';
  const ACCESS_KEY = 'AKIAROUNDTRIPEXAMPLE';
  const SECRET_KEY = 'round-trip-secret-access-key';

  beforeAll(async () => {
    registerCloudProvider({
      provider: 'aws',
      config: z.object({ regions: z.array(z.string()).min(1) }),
      secrets: z.object({ accessKeyId: z.string().min(1), secretAccessKey: z.string().min(1) }),
    });
    h = await bootIntake();
  });
  afterAll(async () => {
    unregisterCloudProvider('aws');
    await h?.close();
  });

  it('exports, adopts every resource without changing it, then stays in sync', async () => {
    const channel = await h.api('POST', '/channels', { name: 'Payments alerts', type: 'slack', config: { webhookUrl: WEBHOOK }, enabled: true });
    const service = await h.api('POST', '/services', { name: 'Payments', description: 'Card payments' });
    const common = { intervalSeconds: 60, serviceId: service.id, channelIds: [channel.id] };
    const health = await h.api('POST', '/monitors', { ...common, type: 'http', name: 'Payments health', config: { url: 'http://127.0.0.1:9/health' }, failureThreshold: 3, severity: 'high', tags: ['team:payments'] });
    const port = await h.api('POST', '/monitors', { ...common, type: 'tcp', name: 'Payments DB port', config: { host: '127.0.0.1', port: 5432 } });
    await h.api('POST', '/monitors', { ...common, type: 'composite', name: 'Payments down', severity: 'critical', config: { monitors: [{ ref: 'a', monitorId: health.id }, { ref: 'b', monitorId: port.id }], expression: 'a || b' } });
    await h.api('POST', '/cloud/accounts', { provider: 'aws', name: 'Payments AWS', config: { regions: ['eu-west-1'] }, secrets: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY }, tags: { team: 'payments' } });

    const exported = await h.api('GET', '/gitops/export?format=files');
    const yaml = (exported.files as Json[]).filter((f) => f.path.endsWith('.yaml')).map((f) => f.content).join('---\n');
    for (const secret of [WEBHOOK, ACCESS_KEY, SECRET_KEY]) expect(JSON.stringify(exported)).not.toContain(secret);
    expect(exported.secretsNeeded).toHaveLength(2);
    expect(exported.secretsNeeded).toEqual(
      expect.arrayContaining([
        { name: 'notificationchannel-payments-alerts', keys: ['webhookurl'], usedBy: ['NotificationChannel/payments-alerts'], exists: false },
        { name: 'cloudaccount-payments-aws', keys: ['accesskeyid', 'secretaccesskey'], usedBy: ['CloudAccount/payments-aws'], exists: false },
      ]),
    );
    expect((exported.files as Json[]).map((f) => f.path)).toContain('SECRETS.md');
    const docs = YAML.parseAllDocuments(yaml).map((d) => d.toJSON() as Json);
    const composite = docs.find((d) => d.spec?.name === 'Payments down')!;
    expect(composite.spec.config.monitors).toEqual([
      { ref: 'a', monitor: 'payments-health' },
      { ref: 'b', monitor: 'payments-db-port' },
    ]);
    expect(composite.spec).toMatchObject({ service: 'payments', channels: ['payments-alerts'] });

    const values: Record<string, string> = { webhookurl: WEBHOOK, accesskeyid: ACCESS_KEY, secretaccesskey: SECRET_KEY };
    for (const s of exported.secretsNeeded as Json[]) {
      await h.api('PUT', `/gitops/secrets/${s.name}`, { data: Object.fromEntries((s.keys as string[]).map((k) => [k, values[k]])) });
    }

    const { plan } = await h.api('POST', '/gitops/plan', { yaml, save: false });
    expect(plan.errors).toEqual([]);
    expect(plan.summary).toMatchObject({ create: 0, delete: 0, adopt: exported.documents });
    for (const c of plan.changes as Json[]) {
      expect(c.adopt).toBe(true);
      // Write-only credentials cannot be compared before the first apply; nothing else may differ.
      for (const d of c.diff as Json[]) expect([c.kind, d.path, d.secret]).toEqual([c.kind, d.path, true]);
    }
    expect(JSON.stringify(plan)).not.toContain(SECRET_KEY);

    const applied = (await h.api('POST', '/gitops/apply', { yaml })).plan;
    expect(applied.results.filter((r: Json) => !r.ok)).toEqual([]);
    expect(applied.status).toBe('applied');

    const again = (await h.api('POST', '/gitops/plan', { yaml, save: false })).plan;
    expect(again.status).toBe('noop');
    expect((again.changes as Json[]).filter((c) => c.action !== 'noop' || c.adopt)).toEqual([]);

    const second = await h.api('GET', '/gitops/export?format=files');
    expect(second.files.filter((f: Json) => f.path.endsWith('.yaml'))).toEqual(exported.files.filter((f: Json) => f.path.endsWith('.yaml')));
    expect((second.secretsNeeded as Json[]).every((s) => s.exists)).toBe(true);

    // The live credentials were not replaced by anything else.
    const accounts = await h.api<Json[]>('GET', '/cloud/accounts');
    expect(accounts.find((a) => a.name === 'Payments AWS')).toMatchObject({ secretFields: ['accessKeyId', 'secretAccessKey'] });
  });

  it('resolves references to unmanaged resources by the name the Resources list shows', async () => {
    const channel = await h.api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: 'http://127.0.0.1:9/ops' }, enabled: true });
    const { items } = await h.api('GET', '/gitops/resources?kind=NotificationChannel');
    const row = (items as Json[]).find((r) => r.id === channel.id)!;
    expect(row).toMatchObject({ name: 'ops-webhook', managed: false });

    const doc = { apiVersion: 'opsvorn.com/v1', kind: 'Monitor', metadata: { name: 'ops-port' }, spec: { name: 'Ops port', type: 'tcp', channels: [row.name], config: { host: '127.0.0.1', port: 9 } } };
    const { plan } = await h.api('POST', '/gitops/apply', { documents: [doc] });
    expect(plan.errors).toEqual([]);
    expect(plan.status).toBe('applied');
    const monitor = (await h.api<Json[]>('GET', '/monitors')).find((m) => m.name === 'Ops port')!;
    expect(monitor.channelIds).toEqual([channel.id]);
  });
});

describe('config as code: reference documents', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('serves an OpenAPI 3.1 description of the whole API', async () => {
    const doc = await h.api('GET', '/openapi.json');
    expect(doc.openapi).toMatch(/^3\.1\./);
    expect(doc.paths['/api/v1/gitops/plan'].post.requestBody).toBeTruthy();
    expect(doc.paths['/api/v1/monitors']).toBeTruthy();
    expect(Object.keys(doc.paths).length).toBeGreaterThan(50);
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).statusCode).toBe(401);
  });

  it('serves the document JSON Schema without credentials', async () => {
    const all = await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gitops/schema/all.json' });
    expect(all.statusCode).toBe(200);
    expect(all.headers['content-type']).toContain('application/schema+json');
    expect(JSON.stringify(all.json())).toContain('"Monitor"');
    const one = await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gitops/schema?kind=monitor' });
    expect(one.statusCode).toBe(200);
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gitops/schema/Nope.json' })).statusCode).toBe(404);
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/gitops/kinds' })).statusCode).toBe(401);
  });

  it('lists the resource kinds with an example for each', async () => {
    const { kinds } = await h.api('GET', '/gitops/kinds');
    const names = (kinds as Json[]).map((k) => k.kind);
    expect(names).toEqual(expect.arrayContaining([...Object.keys(EXAMPLE_COUNTS), 'CloudAccount']));
    for (const k of kinds as Json[]) expect(k.example).toBeTruthy();
  });
});
