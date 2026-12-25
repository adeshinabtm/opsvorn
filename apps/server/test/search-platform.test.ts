// Global search over the security, data and platform areas: test suites, maintenance windows, detection
// rules and signals, vulnerabilities, catalog entities, databases, cloud accounts, data jobs and
// datasets, pipelines, Kubernetes clusters, code repositories, network devices, cloud resources and
// fleet agents.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { refreshSearchIndex } from '../src/search';
import { boot, type Harness, type Json } from './ux-helpers';

let h: Harness;
const ids: Record<string, string> = {};

const search = (q: string) => h.ok('GET', `/search?${new URLSearchParams({ q })}`, { as: h.owner });
const hits = (r: Json): Json[] => r.groups.flatMap((g: Json) => g.hits as Json[]);
const hitOf = (r: Json, type: string) => hits(r).find((x) => x.type === type);

async function one(statement: ReturnType<typeof sql>): Promise<string> {
  const res = (await h.opsvorn.ctx.db.execute(statement)) as unknown as { rows?: { id: string }[] } | { id: string }[];
  const rows = Array.isArray(res) ? res : (res.rows ?? []);
  return rows[0]!.id;
}

const TYPES = [
  'synthetic_suite',
  'maintenance_window',
  'detection_rule',
  'security_signal',
  'vulnerability',
  'catalog_entity',
  'database',
  'cloud_account',
  'data_job',
  'dataset',
  'pipeline',
  'kubernetes_cluster',
  'code_repo',
  'network_device',
  'cloud_resource',
  'fleet_agent',
];

const ARN = 'arn:aws:s3:::quasar-assets';

beforeAll(async () => {
  h = await boot();
  ids.suite = await one(sql`insert into synthetic_suites (name, description) values ('Quasar checkout suite', 'Critical journeys') returning id::text as id`);
  ids.maintenance = await one(
    sql`insert into maintenance_windows (title, strategy, starts_at, ends_at) values ('Quasar database upgrade', 'once', now() - interval '1 hour', now() + interval '1 hour') returning id::text as id`,
  );
  ids.rule = await one(
    sql`insert into siem_rules (key, name, type, severity, tactic, tags) values ('quasar-brute-force', 'Quasar brute force', 'threshold', 'high', 'Credential Access', '["team:secops"]'::jsonb) returning id::text as id`,
  );
  ids.signal = await one(
    sql`insert into siem_signals (rule_name, rule_type, title, severity, status, first_seen, last_seen)
      values ('Quasar brute force', 'threshold', 'Quasar brute force from 203.0.113.9', 'high', 'open', now(), now()) returning id::text as id`,
  );
  await one(
    sql`insert into appsec_vulns (id, aliases, summary, severity, cvss_score) values ('GHSA-quas-ar00-0001', '["CVE-2031-4242"]'::jsonb, 'Quasar parser prototype pollution', 'critical', 9.8) returning id`,
  );
  ids.entity = await one(
    sql`insert into catalog_entities (kind, name, title, owner, system, lifecycle) values ('component', 'quasar-api', 'Quasar API', 'payments', 'checkout', 'production') returning id::text as id`,
  );
  ids.db = await one(
    sql`insert into dbm_instances (name, engine, host, port, connection, status, tags) values ('quasar-orders', 'postgres', 'db.internal', 5432, 'x', 'ok', '{"team":"orders"}'::jsonb) returning id::text as id`,
  );
  ids.account = await one(
    sql`insert into cloud_accounts (provider, name, external_id, secrets) values ('aws', 'Quasar production', '123456789012', 'quasar-secret-key') returning id::text as id`,
  );
  ids.job = await one(
    sql`insert into dataobs_jobs (namespace, name, integration, last_state) values ('airflow', 'quasar_nightly_etl', 'airflow', 'failed') returning id::text as id`,
  );
  ids.dataset = await one(
    sql`insert into dataobs_datasets (namespace, name, platform, owner) values ('snowflake://acme', 'analytics.quasar_orders', 'snowflake', 'data-eng') returning id::text as id`,
  );
  ids.pipeline = await one(sql`insert into ingest_pipelines (name, signal, enabled) values ('Quasar log parsing', 'logs', false) returning id::text as id`);
  await one(sql`insert into k8s_clusters (name, provider, distribution, version, last_seen_at) values ('quasar-prod', 'aws', 'eks', '1.31', now()) returning name as id`);
  ids.repo = await one(
    sql`insert into codesec_repos (name, url, default_branch, services, team) values ('acme/quasar', 'https://git.example.com/acme/quasar', 'main', '["quasar-api"]'::jsonb, 'payments') returning id::text as id`,
  );
  ids.device = await one(
    sql`insert into network_devices (name, host, vendor, sys_location, status, tags) values ('quasar-core-sw1', '10.0.0.2', 'cisco', 'DC1 rack 4', 'down', '{"team":"netops"}'::jsonb) returning id::text as id`,
  );
  await one(
    sql`insert into cloud_resources (id, provider, type, name, account, region, owner, aliases, hash, first_seen_at, last_seen_at, changed_at)
      values (${ARN}, 'aws', 'aws.s3.bucket', 'quasar-assets', '123456789012', 'us-east-1', 'web', '["quasar-assets.s3.amazonaws.com"]'::jsonb, 'h1', now(), now(), now()) returning id`,
  );
  await one(
    sql`insert into cloud_resources (id, provider, type, name, hash, first_seen_at, last_seen_at, changed_at, deleted_at)
      values ('arn:aws:s3:::quasar-retired', 'aws', 'aws.s3.bucket', 'quasar-retired', 'h2', now(), now(), now(), now()) returning id`,
  );
  ids.agent = await one(
    sql`insert into fleet_agents (key, kind, source, name, version, host, env, health_state)
      values ('opamp:quasar01', 'collector', 'opamp', 'quasar-gateway', '0.112.0', 'quasar-gw-1', 'prod', 'unhealthy') returning id::text as id`,
  );
  await refreshSearchIndex(h.opsvorn.ctx, { full: true });
});

afterAll(async () => {
  await h?.opsvorn.close();
});

describe('search across security, data and platform areas', () => {
  it('finds every new type with a link to its page', async () => {
    const r = await search('quasar');
    const types = new Set(hits(r).map((x) => x.type as string));
    for (const t of TYPES) expect(types).toContain(t);

    expect(hitOf(r, 'synthetic_suite')?.url).toBe(`/synthetics/suites?suite=${ids.suite}`);
    expect(hitOf(r, 'maintenance_window')).toMatchObject({ url: '/maintenance', badges: [{ label: 'in progress', tone: 'info' }] });
    expect(hitOf(r, 'detection_rule')).toMatchObject({ url: `/security/rules/${ids.rule}`, badges: [{ label: 'high', tone: 'error' }], owners: ['secops'] });
    expect(hitOf(r, 'security_signal')?.url).toBe(`/security/signals/${ids.signal}`);
    expect(hitOf(r, 'vulnerability')).toMatchObject({ title: 'CVE-2031-4242 (GHSA-quas-ar00-0001)', url: '/app-security/vulnerabilities/GHSA-quas-ar00-0001' });
    expect(hitOf(r, 'catalog_entity')).toMatchObject({ title: 'Quasar API', url: '/catalog/component/quasar-api', owners: ['payments'] });
    expect(hitOf(r, 'database')).toMatchObject({ url: `/databases/instances/${ids.db}`, owners: ['orders'] });
    expect(hitOf(r, 'cloud_account')?.url).toBe('/data-sources/cloud/aws');
    expect(hitOf(r, 'data_job')).toMatchObject({ url: `/data-observability/jobs/${ids.job}`, badges: [{ label: 'failed', tone: 'error' }] });
    expect(hitOf(r, 'dataset')?.url).toBe(`/data-observability/datasets/${ids.dataset}`);
    expect(hitOf(r, 'pipeline')).toMatchObject({ url: `/pipelines/${ids.pipeline}`, badges: [{ label: 'disabled' }] });
    expect(hitOf(r, 'kubernetes_cluster')?.url).toBe('/infrastructure/kubernetes?cluster=quasar-prod');
    expect(hitOf(r, 'code_repo')).toMatchObject({ url: `/code-security/repos/${ids.repo}`, owners: ['payments'] });
    expect(hitOf(r, 'network_device')).toMatchObject({
      url: `/network/devices/${ids.device}`,
      subtitle: 'Network device · cisco · 10.0.0.2 · DC1 rack 4',
      badges: [{ label: 'down', tone: 'error' }],
      owners: ['netops'],
    });
    expect(hitOf(r, 'cloud_resource')).toMatchObject({
      title: 'quasar-assets',
      url: `/cloud-map/catalog?resource=${encodeURIComponent(ARN)}`,
      subtitle: 'S3 bucket · AWS · 123456789012 · us-east-1',
      owners: ['web'],
    });
    expect(hitOf(r, 'fleet_agent')).toMatchObject({
      url: `/fleet/inventory?agent=${ids.agent}`,
      subtitle: 'Collector · v0.112.0 · quasar-gw-1 · prod',
      badges: [{ label: 'unhealthy', tone: 'error' }],
    });
  });

  it('finds cloud resources by ARN or alias and drops deleted ones without a full reload', async () => {
    expect(hitOf(await search(ARN), 'cloud_resource')?.title).toBe('quasar-assets');
    expect(hitOf(await search('quasar-assets.s3.amazonaws.com'), 'cloud_resource')?.title).toBe('quasar-assets');
    expect(hits(await search('quasar-retired'))).toEqual([]);

    await h.opsvorn.ctx.db.execute(sql`update cloud_resources set deleted_at = now(), changed_at = now() where id = ${ARN}`);
    await refreshSearchIndex(h.opsvorn.ctx);
    expect(hitOf(await search('quasar'), 'cloud_resource')).toBeUndefined();
    await h.opsvorn.ctx.db.execute(sql`update cloud_resources set deleted_at = null, changed_at = now() where id = ${ARN}`);
    await refreshSearchIndex(h.opsvorn.ctx);
    expect(hitOf(await search('quasar'), 'cloud_resource')).toBeDefined();
  });

  it('finds a vulnerability by CVE and never indexes cloud account secrets', async () => {
    expect(hitOf(await search('CVE-2031-4242'), 'vulnerability')).toBeDefined();
    expect(hits(await search('quasar-secret-key'))).toEqual([]);
  });

  it('narrows by type words and aliases', async () => {
    const only = async (q: string) => new Set(hits(await search(q)).map((x) => x.type as string));
    expect(await only('type:k8s quasar')).toEqual(new Set(['kubernetes_cluster']));
    expect(await only('type:cve quasar')).toEqual(new Set(['vulnerability']));
    expect(await only('in:signals quasar')).toEqual(new Set(['security_signal']));
    expect(hits(await search('failed jobs')).map((x) => x.title)).toEqual(['quasar_nightly_etl']);
    expect(hits(await search('critical vulnerabilities')).map((x) => x.type)).toEqual(['vulnerability']);
    expect(hits(await search('open signals')).map((x) => x.id)).toEqual([ids.signal]);
    expect(await only('in:devices quasar')).toEqual(new Set(['network_device']));
    expect(await only('type:resource quasar')).toEqual(new Set(['cloud_resource']));
    expect(await only('in:collectors quasar')).toEqual(new Set(['fleet_agent']));
    expect(hits(await search('down devices')).map((x) => x.id)).toEqual([ids.device]);
    expect(hits(await search('unhealthy agents')).map((x) => x.id)).toEqual([ids.agent]);
    expect(hits(await search('healthy agents'))).toEqual([]);
  });

  it('jumps to these by a pasted id', async () => {
    const jump = async (q: string) => (await search(q)).jump[0];
    expect(await jump(ids.signal!)).toMatchObject({ type: 'security_signal', url: `/security/signals/${ids.signal}`, subtitle: 'Security signal · matched by id' });
    expect(await jump(ids.entity!)).toMatchObject({ type: 'catalog_entity', url: '/catalog/component/quasar-api', icon: 'boxes' });
    expect(await jump(ids.account!)).toMatchObject({ type: 'cloud_account', url: '/data-sources/cloud/aws' });
    expect(await jump(ids.suite!)).toMatchObject({ type: 'synthetic_suite', url: `/synthetics/suites?suite=${ids.suite}` });
    expect(await jump(ids.device!)).toMatchObject({ type: 'network_device', url: `/network/devices/${ids.device}`, icon: 'router' });
    expect(await jump(ids.agent!)).toMatchObject({ type: 'fleet_agent', url: `/fleet/inventory?agent=${ids.agent}`, icon: 'radio-tower' });
  });

  it('lists the new types as providers for the palette', async () => {
    const r = await h.ok('GET', '/search/providers', { as: h.owner });
    expect((r.providers as Json[]).map((p) => p.type)).toEqual(expect.arrayContaining(TYPES));
  });
});
