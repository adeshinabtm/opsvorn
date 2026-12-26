import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { apmDeps, changeEvents } from '../src/db/schema';
import { createAlert } from '../src/engine/alerts';
import { changeEnvironmentQuery, type ChangesAround } from '../src/shared/insights';
import { envOf } from '../src/telemetry/insights/around';

type Json = Record<string, any>;
const MIN = 60_000;

describe('what changed before a problem', () => {
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let cookie = '';
  let serviceId = '';

  const call = async (method: string, url: string, body?: unknown): Promise<Json> => {
    const res = await opsvorn.app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as string | undefined, headers: cookie ? { cookie } : {} });
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    if (!cookie) cookie = String(res.headers['set-cookie']).split(';')[0]!;
    return res.json() as Json;
  };
  const alertAbout = async (meta: Json, summary = 'Error rate above 5%') =>
    (await createAlert(opsvorn.ctx, { serviceId, summary, severity: 'high', source: 'api', dedupKey: JSON.stringify(meta) + summary, meta }, { via: 'api', name: 'test' })).alert.id;
  const listed = (d: Json) => (d as ChangesAround).changes.map((c) => [c.title, c.relation]);

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    const { user } = await call('POST', '/auth/setup', { name: 'Olive', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' });
    const policy = await call('POST', '/escalation-policies', { name: 'P', repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: user.id }] }] });
    serviceId = (await call('POST', '/services', { name: 'Shop on-call', escalationPolicyId: policy.id })).id;

    const now = Date.now();
    const { db } = opsvorn.ctx;
    const ts = new Date(Math.floor(now / MIN) * MIN - 5 * MIN);
    const calls = (caller: string, callee: string) => ({ res: 60, ts, caller, callee, env: 'production', kind: 'call', calls: 10 });
    await db.insert(apmDeps).values([calls('checkout', 'payments'), calls('payments', 'ledger'), calls('web', 'checkout')]);
    const change = (title: string, minutesAgo: number, over: Partial<typeof changeEvents.$inferInsert> = {}) => ({ title, ts: new Date(now - minutesAgo * MIN), kind: 'deployment', ...over });
    await db.insert(changeEvents).values([
      change('Deploy checkout', 90, { service: 'checkout', env: 'production' }),
      change('Deploy ledger', 12, { service: 'ledger', env: 'prod' }),
      change('Network rule', 6, { kind: 'infrastructure' }),
      change('Deploy checkout to staging', 5, { service: 'checkout', env: 'staging' }),
      change('Deploy web', 4, { service: 'web', env: 'production' }),
      change('Yesterday', 24 * 60, { service: 'checkout' }),
      change('Pod started', 3, { service: 'checkout', kind: 'infrastructure', priority: 'low' }),
      change('A comment', 2, { service: 'checkout', kind: 'custom' }),
    ]);
  });
  afterAll(() => opsvorn?.close());

  it('lists changes of the service first, then of what it calls, then those without a service', async () => {
    const res = await call('GET', `/alerts/${await alertAbout({ service: 'checkout', env: 'production' })}/changes`);
    expect(res.services).toEqual(['checkout']);
    expect(res.env).toBe('prod');
    expect(listed(res)).toEqual([
      ['Deploy checkout', 'own'],
      ['Deploy ledger', 'dependency'],
      ['Network rule', 'other'],
    ]);
    expect(res.more).toBe(1);
  });

  it('finds an older change of the service behind many others', async () => {
    const now = Date.now();
    await opsvorn.ctx.db.insert(changeEvents).values(Array.from({ length: 250 }, (_, i) => ({ title: `Node ${i}`, ts: new Date(now - 60 * MIN + i * 1000), kind: 'infrastructure', source: 'noise' })));
    const res = await call('GET', `/alerts/${await alertAbout({ service: 'checkout' })}/changes`);
    expect(listed(res).slice(0, 3)).toEqual([
      ['Deploy checkout to staging', 'own'],
      ['Deploy checkout', 'own'],
      ['Deploy ledger', 'dependency'],
    ]);
    expect(res.changes).toHaveLength(8);
    expect(res.more).toBe(255 - 8);
  });

  it('shows every change when no service is known, also for an incident', async () => {
    const alert = await call('GET', `/alerts/${await alertAbout({}, 'Something is wrong')}/changes`);
    expect(alert.services).toEqual([]);
    expect(alert.env).toBeNull();
    expect(listed(alert)[0]).toEqual(['Deploy web', 'other']);
    const incident = await call('POST', '/incidents', { title: 'Customers cannot pay', severity: 'SEV-2', tags: ['service:web'] });
    const res = await call('GET', `/incidents/${incident.key}/changes`);
    expect(res.services).toEqual(['web']);
    expect(listed(res).slice(0, 2)).toEqual([
      ['Deploy web', 'own'],
      ['Deploy checkout to staging', 'dependency'],
    ]);
  });

  it('reads the environment from the alert or the query of its monitor, if there is only one', () => {
    expect(envOf({ env: 'Production' })).toBe('prod');
    expect(envOf({ group: { env: 'stage' } })).toBe('staging');
    expect(envOf({}, { query: 'sum:requests{service:web,env:prod}' })).toBe('prod');
    expect(envOf({}, { queries: [{ query: 'service:web env:"qa-1" status:error' }] })).toBe('qa-1');
    expect(envOf({ tags: ['service:web', 'env:Production'] })).toBe('prod');
    expect(envOf({}, { tags: { env: 'stg' } })).toBe('staging');
    expect(envOf({ env: 'prod' }, { query: 'avg:cpu{env:dev}' })).toBeNull();
    expect(envOf({}, { query: 'avg:cpu{!env:dev,my_env:x}' })).toBeNull();
  });

  it('counts and links only the environment named by an alert or incident, plus changes with no environment', async () => {
    const now = Date.now();
    const alert = await alertAbout({ service: 'isolated', env: 'prod' });
    const incident = await call('POST', '/incidents', { title: 'Isolated incident', severity: 'SEV-2', tags: ['service:isolated', 'env:production'] });
    const before = await call('GET', `/alerts/${alert}/changes`);
    const event = (title: string, service: string | null, env: string | null) => ({ title, kind: 'deployment', service, env, ts: new Date(now - 7 * MIN) });
    await opsvorn.ctx.db.insert(changeEvents).values([
      event('Production release', 'isolated', 'Production'),
      event('Legacy production release', 'isolated', 'prd'),
      event('Global release', null, null),
      event('Empty environment', null, ''),
      event('Wrong environment', 'isolated', 'staging'),
      event('Wrong environment elsewhere', 'another', 'dev'),
    ]);
    const alertChanges = await call('GET', `/alerts/${alert}/changes`);
    const incidentChanges = await call('GET', `/incidents/${incident.key}/changes`);
    for (const d of [alertChanges, incidentChanges]) {
      expect(d.env).toBe('prod');
      expect(d.changes.map((c: Json) => c.title)).toEqual(expect.arrayContaining(['Production release', 'Legacy production release', 'Global release', 'Empty environment']));
      expect(d.changes.map((c: Json) => c.title)).not.toContain('Wrong environment');
      expect(d.more).toBe(before.more + 4);
    }

    const linked = await call('GET', `/events?${new URLSearchParams({ from: String(alertChanges.from), to: String(alertChanges.to), kind: 'deployment,config,feature_flag,infrastructure', q: changeEnvironmentQuery(alertChanges.env) })}`);
    const titles = linked.events.map((e: Json) => e.title);
    expect(titles).toEqual(expect.arrayContaining(['Production release', 'Legacy production release', 'Global release', 'Empty environment']));
    expect(titles).not.toContain('Wrong environment');
    expect(titles).not.toContain('Wrong environment elsewhere');
    expect(changeEnvironmentQuery('constructor')).toContain('env:constructor');
  });
});
