// Global search over the product areas added after the base providers: cases, workflows and runbooks,
// RPA bots, load tests, chaos experiments, feature flags, cloud security findings and certificates.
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

beforeAll(async () => {
  h = await boot();
  const project = await one(sql`insert into case_projects (key, name) values ('OPS', 'Operations') returning id::text as id`);
  ids.case = await one(
    sql`insert into cases (project_id, number, title, priority, team, labels) values (${project}::uuid, 7, 'Rotate the zephyr signing keys', 'P2', 'platform', '["security"]'::jsonb) returning id::text as id`,
  );
  ids.workflow = await one(sql`insert into workflows (name, trigger_type, tags) values ('Zephyr restart workflow', 'manual', '[]'::jsonb) returning id::text as id`);
  ids.runbook = await one(sql`insert into workflows (name, trigger_type, runbook) values ('Zephyr failover runbook', 'manual', true) returning id::text as id`);
  ids.bot = await one(sql`insert into rpa_bots (slug, name) values ('zephyr-invoices', 'Zephyr invoice bot') returning id::text as id`);
  ids.load = await one(
    sql`insert into load_tests (name, kind, secrets) values ('Zephyr checkout soak', 'script', '{"TOKEN":"hunter2-zephyr"}'::jsonb) returning id::text as id`,
  );
  ids.chaos = await one(
    sql`insert into chaos_experiments (name, hypothesis, last_verdict) values ('Zephyr zone loss', 'Checkout survives losing a zone', 'held') returning id::text as id`,
  );
  ids.flag = await one(
    sql`insert into feature_flags (key, name, default_on_variation, default_off_variation, salt) values ('zephyr-new-checkout', 'Zephyr new checkout', 0, 1, 's') returning id::text as id`,
  );
  await one(
    sql`insert into feature_flags (key, name, default_on_variation, default_off_variation, salt, archived_at) values ('zephyr-old', 'Zephyr archived flag', 0, 1, 's', now()) returning id::text as id`,
  );
  const account = await one(sql`insert into posture_accounts (key, kind, provider, name) values ('acct-zephyr', 'fixture', 'aws', 'Zephyr prod') returning id::text as id`);
  const resource = await one(
    sql`insert into posture_resources (account_id, provider, type, resource_id, name, hash) values (${account}::uuid, 'aws', 's3_bucket', 'arn:aws:s3:::zephyr-logs', 'zephyr-logs', 'h') returning id::text as id`,
  );
  ids.finding = await one(
    sql`insert into posture_findings (rule_id, resource_id, account_id, provider, resource_type, status, severity, rule_severity, message)
      values ('aws-s3-public', ${resource}::uuid, ${account}::uuid, 'aws', 's3_bucket', 'fail', 'high', 'high', 'Zephyr logs bucket is public') returning id::text as id`,
  );
  await one(
    sql`insert into posture_findings (rule_id, resource_id, account_id, provider, resource_type, status, severity, rule_severity, message)
      values ('aws-s3-versioning', ${resource}::uuid, ${account}::uuid, 'aws', 's3_bucket', 'pass', 'low', 'low', 'Zephyr passing check') returning id::text as id`,
  );
  ids.cert = await one(sql`insert into cert_endpoints (host, port, status, issuer) values ('zephyr.example.com', 443, 'warning', 'R11') returning id::text as id`);
  await refreshSearchIndex(h.opsvorn.ctx, { full: true });
});

afterAll(async () => {
  await h?.opsvorn.close();
});

describe('search across product areas', () => {
  it('finds cases, workflows, runbooks, bots, load tests, experiments, flags, findings and certificates', async () => {
    const r = await search('zephyr');
    const types = new Set(hits(r).map((x) => x.type as string));
    for (const t of ['case', 'workflow', 'rpa_bot', 'load_test', 'chaos_experiment', 'feature_flag', 'cloud_finding', 'certificate']) expect(types).toContain(t);

    expect(hitOf(r, 'case')).toMatchObject({ title: 'OPS-7 Rotate the zephyr signing keys', url: '/cases/OPS-7' });
    const flows = hits(r).filter((x) => x.type === 'workflow');
    expect(flows.find((x) => x.id === ids.runbook)?.url).toBe(`/workflows/runbooks/${ids.runbook}`);
    expect(flows.find((x) => x.id === ids.workflow)?.url).toBe(`/workflows/${ids.workflow}`);
    expect(hitOf(r, 'rpa_bot')?.url).toBe(`/rpa/bots/${ids.bot}`);
    expect(hitOf(r, 'load_test')?.url).toBe(`/load-tests/${ids.load}`);
    expect(hitOf(r, 'chaos_experiment')).toMatchObject({ url: `/chaos/experiments/${ids.chaos}`, badges: [{ label: 'Hypothesis held', tone: 'ok' }] });
    expect(hitOf(r, 'feature_flag')?.url).toBe('/feature-flags/zephyr-new-checkout');
    expect(hitOf(r, 'cloud_finding')).toMatchObject({ url: `/cloud-security/findings/${ids.finding}`, badges: [{ label: 'high', tone: 'error' }] });
    expect(hitOf(r, 'certificate')).toMatchObject({ title: 'zephyr.example.com', url: `/certificates/${ids.cert}` });
  });

  it('leaves out archived flags, passing checks and secrets', async () => {
    const all = hits(await search('zephyr'));
    expect(all.filter((x) => x.type === 'feature_flag').map((x) => x.title)).toEqual(['Zephyr new checkout']);
    expect(all.filter((x) => x.type === 'cloud_finding')).toHaveLength(1);
    expect(hits(await search('hunter2'))).toEqual([]);
  });

  it('finds a case by its key and any of these by a pasted id', async () => {
    expect(hitOf(await search('OPS-7'), 'case')?.url).toBe('/cases/OPS-7');
    const jump = async (q: string) => (await search(q)).jump[0];
    expect(await jump(ids.flag!)).toMatchObject({ type: 'feature_flag', title: 'Zephyr new checkout', url: '/feature-flags/zephyr-new-checkout', subtitle: 'Feature flag · matched by id' });
    expect(await jump(ids.runbook!)).toMatchObject({ type: 'workflow', url: `/workflows/runbooks/${ids.runbook}` });
    expect(await jump(ids.case!)).toMatchObject({ type: 'case', url: '/cases/OPS-7', icon: 'ticket' });
    expect(await jump(ids.finding!)).toMatchObject({ type: 'cloud_finding', url: `/cloud-security/findings/${ids.finding}` });
  });

  it('lists the new types as providers for the palette', async () => {
    const r = await h.ok('GET', '/search/providers', { as: h.owner });
    const types = (r.providers as Json[]).map((p) => p.type);
    expect(types).toEqual(expect.arrayContaining(['case', 'workflow', 'rpa_bot', 'load_test', 'chaos_experiment', 'feature_flag', 'cloud_finding', 'certificate']));
  });
});
