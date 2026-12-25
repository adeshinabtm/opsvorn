import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, postureAccounts, services } from '../src/db/schema';
import { queueReevaluation } from '../src/security/posture/customrules';
import { expireMutes } from '../src/security/posture/findings';
import { POSTURE_FIXTURES } from '../src/security/posture/fixtures';
import { demoTerraformPlan } from '../src/security/posture/fixtures/iac';
import { loadCatalog } from '../src/security/posture/rules';
import { collectAccount, runScan, scanRunning } from '../src/security/posture/scan';
import type { CollectedResource } from '../src/security/posture/types';
import type {
  AttackPath,
  ComplianceFrameworkDetail,
  ComplianceFrameworkSummary,
  IacScanDetail,
  IacScanSummary,
  IdentityRisksResponse,
  PostureAccount,
  PostureFinding,
  PostureFindingDetail,
  PostureFindingsResponse,
  PostureGroupsResponse,
  PostureMeta,
  PostureOverview,
  PostureResourceDetail,
  PostureResourcesResponse,
  PostureRuleDetail,
  PostureScan,
  PostureSettings,
  RulePreviewResponse,
} from '../src/shared/posture';
import { bootIntake, type Harness } from './intake-helpers';

// The posture pipeline end to end over the API: fixture accounts scanned through the fake cloud
// transports, the findings lifecycle (fix, reopen, delete, mute and expiry), paging the owning
// service, rules (built-in overrides and custom rules), compliance, IaC scans from CI and RBAC.

const DAY = 86_400_000;
const T0 = Date.now();
const PII = 'acme-customer-pii-exports';
const RANDOM_UUID = '6f1c2b8e-4d4a-4c55-9a51-0f7a3c1e9b20';

let h: Harness;
let checkoutId: string;
const account: Record<string, string> = {};
/** The open `aws-s3-public` finding on the PII bucket, the one finding that pages (service tag checkout). */
let pii: PostureFinding;
let viewer: { id: string; cookie: string };
let responder: { id: string; cookie: string };

const ctx = () => h.opsvorn.ctx;

const qs = (q: Record<string, string | number>) => new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])).toString();
const findings = (q: Record<string, string | number> = {}) => h.api<PostureFindingsResponse>('GET', `/posture/findings?${qs({ limit: 500, ...q })}`);
const detail = (id: string) => h.api<PostureFindingDetail>('GET', `/posture/findings/${id}`);

/** CSPM pages raised for a finding's dedup key, oldest first. */
const pages = (ruleId: string, resourceId: string) =>
  ctx()
    .db.select()
    .from(alerts)
    .where(and(eq(alerts.source, 'cspm'), eq(alerts.dedupKey, `cspm:${ruleId}:${resourceId}`)))
    .orderBy(asc(alerts.id));
const allPages = () => ctx().db.select().from(alerts).where(eq(alerts.source, 'cspm')).orderBy(asc(alerts.id));
const openPages = async (ruleId: string, resourceId: string) => (await pages(ruleId, resourceId)).filter((a) => a.status !== 'resolved');

/** Rescans the AWS fixture as collected at T0, after editing (or dropping, on null) resources. */
function rescanAws(edit?: (r: CollectedResource) => CollectedResource | null, incompleteTypes?: string[]): Promise<PostureScan> {
  return runScan(ctx(), account.aws!, {
    trigger: 'manual',
    now: T0,
    collect: async (row) => {
      const res = await collectAccount(ctx(), row, T0);
      const resources = res.resources.flatMap((r) => {
        const out = edit ? edit(structuredClone(r)) : r;
        return out ? [out] : [];
      });
      return { ...res, resources, incompleteTypes: incompleteTypes ?? res.incompleteTypes };
    },
  });
}

/** Waits for rule re-evaluation that outlived the request (slow machines). */
async function settled(change: { evaluated: boolean }): Promise<void> {
  if (!change.evaluated) await queueReevaluation(ctx());
}

async function waitForScan(accountId: string): Promise<void> {
  for (let i = 0; i < 240 && scanRunning(accountId); i++) await new Promise((r) => setTimeout(r, 250));
  expect(scanRunning(accountId)).toBe(false);
}

beforeAll(async () => {
  h = await bootIntake();
  const [svc] = await ctx().db.insert(services).values({ name: 'Checkout' }).returning();
  checkoutId = svc!.id;
  const rows = await ctx()
    .db.insert(postureAccounts)
    .values(
      POSTURE_FIXTURES.map((f) => ({
        key: `fixture:${f.name}`,
        kind: f.provider === 'kubernetes' ? 'kubernetes' : 'cloud',
        provider: f.provider,
        name: f.label,
        externalId: f.externalId,
        fixture: f.name,
        enabled: true,
        createdAt: new Date(T0),
      })),
    )
    .returning();
  for (const row of rows) account[row.provider] = row.id;
  for (const row of rows) {
    const scan = await runScan(ctx(), row.id, { trigger: 'manual', now: T0 });
    expect(scan).toMatchObject({ status: 'ok', errors: [] });
  }
  viewer = await h.addUser('Vera', 'viewer');
  responder = await h.addUser('Rory', 'responder');
}, 120_000);

afterAll(async () => {
  await h?.close();
});

describe('scanning and the explorer', () => {
  it('inventories every fixture account', async () => {
    const accounts = await h.api<PostureAccount[]>('GET', '/posture/accounts');
    const byProvider = new Map(accounts.filter((a) => Object.values(account).includes(a.id)).map((a) => [a.provider, a]));
    expect(byProvider.get('aws')).toMatchObject({ status: 'ok', resourceCount: 220, externalId: '111122223333', lastError: null });
    expect(byProvider.get('gcp')).toMatchObject({ status: 'ok', resourceCount: 29 });
    expect(byProvider.get('azure')).toMatchObject({ status: 'ok', resourceCount: 33 });
    expect(byProvider.get('kubernetes')).toMatchObject({ status: 'ok', resourceCount: 52 });
    for (const a of byProvider.values()) {
      expect(a.openFindings).toBeGreaterThan(0);
      expect(a.score).toBeGreaterThan(0);
      expect(a.score).toBeLessThan(100);
    }

    const buckets = await h.api<PostureResourcesResponse>('GET', `/posture/resources?${qs({ type: 'aws.s3.bucket', limit: 500 })}`);
    expect(buckets.total).toBe(29);
    const exposed = await h.api<PostureResourcesResponse>('GET', `/posture/resources?${qs({ exposed: 'true', q: PII })}`);
    expect(exposed.resources.map((r) => r.name)).toEqual([PII]);
  });

  it('lists open findings ranked by risk, with facets', async () => {
    const res = await findings();
    expect(res.total).toBeGreaterThan(50);
    expect(res.findings).toHaveLength(res.total);
    expect(res.findings.every((f) => f.state === 'open')).toBe(true);
    const risks = res.findings.map((f) => f.riskScore);
    expect(risks).toEqual([...risks].sort((a, b) => b - a));
    expect(res.facets.severity!.reduce((n, v) => n + v.count, 0)).toBe(res.total);
    expect(res.facets.provider!.map((v) => v.value).sort()).toEqual(['aws', 'azure', 'gcp', 'kubernetes']);

    const overview = await h.api<PostureOverview>('GET', '/posture/overview');
    expect(overview.openTotal).toBe(res.total);
    expect(overview.score).toBeGreaterThan(50);
    expect(overview.score).toBeLessThan(100);
    expect(overview.compliance).toHaveLength(9);
    expect(overview.byProvider.map((p) => p.provider).sort()).toEqual(['aws', 'azure', 'gcp', 'kubernetes']);
    expect(overview.trend.length).toBeGreaterThan(0);
    expect(overview.lastScanAt).not.toBeNull();

    const found = res.findings.find((f) => f.ruleId === 'aws-s3-public' && f.resource.name === PII);
    expect(found).toMatchObject({ severity: 'critical', ruleSeverity: 'critical', service: 'checkout', provider: 'aws' });
    expect(found!.riskFactors).toEqual(expect.arrayContaining(['internet-exposed', 'sensitive-data', 'production']));
    pii = found!;

    const groups = await h.api<PostureGroupsResponse>('GET', '/posture/findings?groupBy=rule&limit=500');
    expect(groups.groups.reduce((n, g) => n + g.count, 0)).toBe(res.total);
    expect(groups.groups.find((g) => g.key === 'aws-s3-public')!.findingIds).toContain(pii.id);
  });

  it('pages the owning service once per finding', async () => {
    const all = await allPages();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ serviceId: checkoutId, status: 'triggered', severity: 'critical', dedupKey: `cspm:aws-s3-public:${pii.resource.resourceId}` });
    expect(all[0]!.summary).toContain(PII);

    const d = await detail(pii.id);
    expect(d.alertId).toBe(all[0]!.id);
    expect(d.alert).toMatchObject({ kind: 'page', serviceId: checkoutId });
    expect(d.history.map((e) => e.kind)).toEqual(expect.arrayContaining(['opened', 'paged']));
    expect(d.evidence.length).toBeGreaterThan(0);
    expect(d.rule).toMatchObject({ id: 'aws-s3-public', custom: false });
    expect(d.rule.remediation.terraform).toContain('aws_s3_bucket_public_access_block');
    expect(d.related.map((f) => f.ruleId)).toContain('aws-s3-block-public-access');
    expect(d.resourceTags.service).toBe('checkout');

    const again = await rescanAws();
    expect(again).toMatchObject({ status: 'ok', newFindings: 0, resolvedFindings: 0, changes: 0 });
    expect(await allPages()).toHaveLength(1);
  });

  it('shows the resource, its relationships and identity and attack path context', async () => {
    const res = await h.api<PostureResourceDetail>('GET', `/posture/resources/${pii.resource.id}`);
    expect(res).toMatchObject({ name: PII, type: 'aws.s3.bucket', internetExposed: true, service: 'checkout', deletedAt: null });
    expect(res.config.public).toBe(true);
    expect(res.relationships.map((r) => r.type)).toContain('logs-to');
    expect(res.findings.map((f) => f.ruleId)).toContain('aws-s3-public');
    expect(res.history.map((s) => s.kind)).toEqual(['created']);

    const identity = await h.api<IdentityRisksResponse>('GET', '/posture/identity');
    expect(identity.summary.withoutMfa).toBeGreaterThan(0);
    expect(identity.principals.find((p) => p.name === 'legacy-etl')).toMatchObject({ admin: true, kind: 'user' });

    const paths = await h.api<AttackPath[]>('GET', '/posture/attack-paths');
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p.edges).toHaveLength(p.nodes.length - 1);
    expect((await h.api<PostureOverview>('GET', '/posture/overview')).attackPaths).toBe(paths.length);

    const meta = await h.api<PostureMeta>('GET', '/posture/meta');
    expect(meta.ruleCount).toBeGreaterThanOrEqual(200);
    expect(meta.frameworks).toHaveLength(9);
    expect(meta.resourceTypes.find((t) => t.id === 'aws.s3.bucket')).toMatchObject({ count: 29, provider: 'aws' });
  });

  it('exports CSV and rejects unknown formats or groupings', async () => {
    const csv = await h.apiRaw('GET', '/posture/findings?format=csv&rule=aws-s3-public');
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(String(csv.headers['content-disposition'])).toMatch(/^attachment; filename="opsvorn-cspm-findings-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(csv.body.split('\n')[0]).toMatch(/^id,state,severity,rule_severity,risk_score,/);
    expect(csv.body).toContain(PII);

    expect((await h.apiRaw('GET', '/posture/findings?format=xml')).statusCode).toBe(400);
    expect((await h.apiRaw('GET', '/posture/findings?groupBy=owner')).statusCode).toBe(400);
  });

  it('treats garbage filters as matching nothing', async () => {
    expect((await findings({ account: 'not-a-uuid' })).total).toBe(0);
    expect((await findings({ resource: 'nope' })).total).toBe(0);
    expect((await findings({ severity: 'bogus' })).total).toBe(0);
    expect((await h.api<PostureResourcesResponse>('GET', '/posture/resources?account=nope')).total).toBe(0);
    expect(await h.api('GET', '/posture/scans?account=nope')).toEqual([]);
    expect((await h.apiRaw('GET', '/posture/findings/not-a-uuid')).statusCode).toBe(400);
    expect((await h.apiRaw('GET', `/posture/findings/${RANDOM_UUID}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', '/posture/compliance/bogus')).statusCode).toBe(400);
  });
});

describe('the findings lifecycle', () => {
  it('resolves a fixed finding and its page, then reopens and pages again', async () => {
    const [first] = await pages('aws-s3-public', pii.resource.resourceId);
    const fixed = await rescanAws((r) => (r.name === PII ? { ...r, config: { ...r.config, public: false } } : r));
    expect(fixed.resolvedFindings).toBeGreaterThanOrEqual(1);
    expect(fixed.changes).toBe(1);
    // The detail keeps pointing at the page the finding raised, now resolved with it.
    expect(await detail(pii.id)).toMatchObject({ state: 'resolved', resolution: 'passed', alertId: first!.id });
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toEqual([]);

    const broken = await rescanAws();
    expect(broken.newFindings).toBeGreaterThanOrEqual(1);
    const d = await detail(pii.id);
    expect(d).toMatchObject({ state: 'open', resolution: null });
    expect(d.history.map((e) => e.kind)).toEqual(expect.arrayContaining(['resolved', 'reopened']));
    const list = await pages('aws-s3-public', pii.resource.resourceId);
    expect(list.map((a) => a.status)).toEqual(['resolved', 'triggered']);
    expect(d.alertId).toBe(list[1]!.id);
  });

  it('keeps resources of types that could not be listed, and resolves findings of deleted ones', async () => {
    const dropPii = (r: CollectedResource) => (r.name === PII ? null : r);
    const partial = await rescanAws(dropPii, ['aws.s3.bucket']);
    expect(partial.status).toBe('ok');
    expect(await detail(pii.id)).toMatchObject({ state: 'open' });
    expect((await h.api<PostureResourceDetail>('GET', `/posture/resources/${pii.resource.id}`)).deletedAt).toBeNull();

    const gone = await rescanAws(dropPii);
    expect(gone.resolvedFindings).toBeGreaterThanOrEqual(1);
    expect(await detail(pii.id)).toMatchObject({ state: 'resolved', resolution: 'resource-deleted' });
    const res = await h.api<PostureResourceDetail>('GET', `/posture/resources/${pii.resource.id}`);
    expect(res.deletedAt).not.toBeNull();
    expect(res.history.map((s) => s.kind)).toContain('deleted');
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toEqual([]);

    await rescanAws();
    expect(await detail(pii.id)).toMatchObject({ state: 'open' });
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toHaveLength(1);
  });

  it('mutes with a reason and expiry, releasing the page, and alerts again when the mute ends', async () => {
    expect((await h.apiRaw('POST', '/posture/findings/mute', { ids: [pii.id] })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/posture/findings/mute', { ids: [pii.id], reason: 'x', until: new Date(Date.now() - 60_000).toISOString() })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/posture/findings/mute', { ids: [pii.id], reason: 'x', durationDays: 1, until: new Date(Date.now() + DAY).toISOString() })).statusCode).toBe(
      400,
    );
    expect((await h.apiRaw('POST', '/posture/findings/mute', { ids: [pii.id], reason: 'x', extra: true })).statusCode).toBe(400);

    const muted = await h.api<{ count: number; ids: string[] }>('POST', '/posture/findings/mute', { ids: [pii.id], reason: 'Partner migration exception', durationDays: 1 });
    expect(muted).toEqual({ count: 1, ids: [pii.id] });
    const d = await detail(pii.id);
    expect(d.state).toBe('muted');
    expect(d.muted).toMatchObject({ reason: 'Partner migration exception' });
    expect(Date.parse(d.muted!.until!)).toBeGreaterThan(Date.now());
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toEqual([]);
    expect((await findings({ state: 'muted' })).findings.map((f) => f.id)).toEqual([pii.id]);
    expect((await h.api<PostureOverview>('GET', '/posture/overview')).muted).toBe(1);
    expect((await findings()).findings.some((f) => f.id === pii.id)).toBe(false);

    // Muting a muted finding again edits the mute (a new reason or expiry).
    expect(await h.api('POST', '/posture/findings/mute', { ids: [pii.id], reason: 'Extended for the partner migration', durationDays: 1 })).toEqual({ count: 1, ids: [pii.id] });
    expect((await detail(pii.id)).muted).toMatchObject({ reason: 'Extended for the partner migration' });

    expect(await expireMutes(ctx(), () => loadCatalog(ctx()), Date.now() + 2 * DAY)).toBe(1);
    const after = await detail(pii.id);
    expect(after.state).toBe('open');
    expect(after.history.map((e) => e.kind)).toEqual(expect.arrayContaining(['muted', 'mute-expired']));
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toHaveLength(1);
  });

  it('mutes and unmutes everything matching explorer filters', async () => {
    const open = await findings({ rule: 'aws-s3-public' });
    expect(open.total).toBeGreaterThanOrEqual(2);
    const muted = await h.api<{ count: number; ids: string[] }>('POST', '/posture/findings/mute', { query: { rule: 'aws-s3-public' }, reason: 'Bulk review' });
    expect(muted.count).toBe(open.total);
    expect((await findings({ rule: 'aws-s3-public' })).total).toBe(0);
    const unmuted = await h.api<{ count: number }>('POST', '/posture/findings/unmute', { query: { rule: 'aws-s3-public' } });
    expect(unmuted.count).toBe(open.total);
    expect((await findings({ rule: 'aws-s3-public' })).total).toBe(open.total);
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toHaveLength(1);
  });
});

describe('rules', () => {
  it('disables a built-in rule (resolving its findings and pages) and re-enables it', async () => {
    const off = await h.api<{ rule: PostureRuleDetail; evaluated: boolean }>('PATCH', '/posture/rules/aws-s3-public', { enabled: false });
    expect(off.rule.enabled).toBe(false);
    expect(await detail(pii.id)).toMatchObject({ state: 'resolved', resolution: 'rule-disabled' });
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toEqual([]);

    const on = await h.api<{ rule: PostureRuleDetail; evaluated: boolean }>('PATCH', '/posture/rules/aws-s3-public', { enabled: true });
    await settled(on);
    expect(await detail(pii.id)).toMatchObject({ state: 'open' });
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toHaveLength(1);

    const regraded = await h.api<{ rule: PostureRuleDetail; evaluated: boolean }>('PATCH', '/posture/rules/aws-s3-public', { severity: 'high' });
    await settled(regraded);
    expect(regraded.rule).toMatchObject({ severity: 'high', defaultSeverity: 'critical' });
    expect((await detail(pii.id)).ruleSeverity).toBe('high');
    const restored = await h.api<{ rule: PostureRuleDetail; evaluated: boolean }>('PATCH', '/posture/rules/aws-s3-public', { severity: null });
    await settled(restored);
    expect(restored.rule.severity).toBe('critical');
    expect((await detail(pii.id)).ruleSeverity).toBe('critical');

    expect((await h.apiRaw('PATCH', '/posture/rules/aws-s3-public', {})).statusCode).toBe(400);
    expect((await h.apiRaw('PATCH', '/posture/rules/no-such-rule', { enabled: false })).statusCode).toBe(404);
  }, 120_000);

  it('previews, creates, edits and deletes a custom rule', async () => {
    const buckets = (await h.api<PostureResourcesResponse>('GET', `/posture/resources?${qs({ type: 'aws.s3.bucket', limit: 500 })}`)).resources;
    const lacking = (tag: string) => buckets.filter((b) => !(tag in b.tags)).length;
    expect(lacking('data-classification')).toBeGreaterThan(0);
    expect(lacking('data-classification')).toBeLessThan(buckets.length);

    const body = {
      title: 'S3 buckets need a data classification tag',
      provider: 'aws',
      resourceType: 'aws.s3.bucket',
      severity: 'low',
      condition: { path: 'tags.data-classification', op: 'exists' },
      frameworks: { soc2: ['CC3.2'] },
    };
    const preview = await h.api<RulePreviewResponse>('POST', '/posture/rules/preview', body, viewer.cookie);
    expect(preview).toMatchObject({ evaluated: buckets.length, failing: lacking('data-classification'), passing: buckets.length - lacking('data-classification'), skipped: 0 });
    expect(preview.results[0]!.pass).toBe(false);

    expect((await h.apiRaw('POST', '/posture/rules/custom', { ...body, resourceType: 'gcp.storage.bucket' })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/posture/rules/custom', { ...body, resourceType: 'aws.nope' })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/posture/rules/custom', { ...body, condition: { path: 'x', op: 'resembles' } })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/posture/rules/custom', body, viewer.cookie)).statusCode).toBe(403);

    const created = await h.apiRaw('POST', '/posture/rules/custom', body, responder.cookie);
    expect(created.statusCode).toBe(201);
    const change = created.json() as { rule: PostureRuleDetail; evaluated: boolean };
    await settled(change);
    const ruleId = 'custom-s3-buckets-need-a-data-classification-tag';
    expect(change.rule).toMatchObject({ id: ruleId, custom: true, enabled: true, severity: 'low', frameworks: { soc2: ['CC3.2'] } });
    const customId = change.rule.customId!;
    expect(customId).toBeTruthy();
    const mine = await findings({ rule: ruleId });
    expect(mine.total).toBe(lacking('data-classification'));
    expect(mine.findings.every((f) => f.ruleSeverity === 'low' && f.frameworks.includes('soc2'))).toBe(true);
    expect((await h.api<PostureRuleDetail>('GET', `/posture/rules/${ruleId}`)).counts.fail).toBe(mine.total);

    const edited = await h.api<{ rule: PostureRuleDetail; evaluated: boolean }>('PUT', `/posture/rules/custom/${customId}`, {
      ...body,
      condition: { path: 'tags.team', op: 'exists' },
    });
    await settled(edited);
    expect(edited.rule.id).toBe(ruleId);
    expect((await findings({ rule: ruleId })).total).toBe(lacking('team'));

    expect(await h.api('DELETE', `/posture/rules/custom/${customId}`, undefined, responder.cookie)).toEqual({ ok: true, ruleId });
    expect((await h.apiRaw('GET', `/posture/rules/${ruleId}`)).statusCode).toBe(404);
    expect((await findings({ rule: ruleId, state: 'open,resolved,muted,pass' })).total).toBe(0);
  }, 120_000);
});

describe('compliance', () => {
  it('scores frameworks and renders a printable report', async () => {
    const summaries = await h.api<ComplianceFrameworkSummary[]>('GET', '/posture/compliance');
    expect(summaries).toHaveLength(9);
    const cis = summaries.find((s) => s.id === 'cis-aws')!;
    expect(cis.score).toBeGreaterThan(50);
    expect(cis.score).toBeLessThan(100);
    expect(cis.resources.fail).toBeGreaterThan(0);
    expect(cis.controls.passed + cis.controls.failed + cis.controls.noData).toBe(cis.controls.total);

    const d = await h.api<ComplianceFrameworkDetail>('GET', '/posture/compliance/cis-aws');
    expect(d.framework.id).toBe('cis-aws');
    const control = d.controls.find((c) => c.rules.some((r) => r.id === 'aws-s3-public'))!;
    expect(control.status).toBe('fail');
    expect(d.controls.filter((c) => c.status === 'fail')).toHaveLength(cis.controls.failed);

    const report = await h.apiRaw('GET', '/posture/compliance/cis-aws/report?download=1');
    expect(report.statusCode).toBe(200);
    expect(report.headers['content-type']).toContain('text/html');
    expect(String(report.headers['content-disposition'])).toContain('attachment; filename="opsvorn-cis-aws-report-');
    expect(report.body).toContain('CIS AWS Foundations Benchmark compliance report');
  });
});

describe('IaC scans from CI', () => {
  const MANIFEST = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: shop
spec:
  template:
    spec:
      containers:
        - name: api
          image: acme/api:1.4.2
          securityContext:
            privileged: true
`;

  it('gates a raw Terraform plan posted with an API key', async () => {
    const { token } = await h.api<{ token: string }>('POST', '/api-keys', { name: 'CI', role: 'responder' });
    const post = (payload: string, contentType: string, query = '', key = token) =>
      h.opsvorn.app.inject({
        method: 'POST',
        url: `/api/v1/posture/iac/scans${query}`,
        payload,
        headers: { 'content-type': contentType, ...(key ? { authorization: `Bearer ${key}` } : {}) },
      });

    const res = await post(JSON.stringify(demoTerraformPlan()), 'application/json', `?${qs({ repo: 'acme/infrastructure', pullRequest: '482', commit: '9f2c4e1' })}`);
    expect(res.statusCode).toBe(201);
    const scan = res.json() as IacScanDetail;
    expect(scan).toMatchObject({
      name: 'acme/infrastructure #482',
      formats: ['terraform-plan'],
      failOn: 'high',
      passed: false,
      exitCode: 1,
      findingCount: 6,
      resourceCount: 4,
      counts: { critical: 1, high: 2, medium: 3, low: 0, info: 0 },
      source: { repo: 'acme/infrastructure', pullRequest: '482', commit: '9f2c4e1' },
      createdBy: 'Olive Owner',
      errors: [],
    });
    expect(scan.findings[0]).toMatchObject({ ruleId: 'aws-s3-public', address: 'aws_s3_bucket.exports', file: 'plan.json' });

    const yaml = await post(MANIFEST, 'application/yaml', '?path=k8s/api.yaml&failOn=none');
    expect(yaml.statusCode).toBe(201);
    expect(yaml.json()).toMatchObject({ formats: ['kubernetes'], passed: true, exitCode: 0, resourceCount: 1 });
    expect((yaml.json() as IacScanDetail).findings.find((f) => f.ruleId === 'k8s-privileged')).toMatchObject({ file: 'k8s/api.yaml', line: 1 });

    // Nothing readable: the gate fails rather than passing an unchecked change. Terraform source is
    // answered with how to produce the plan that gets scanned.
    const hcl = await post('resource "aws_s3_bucket" "x" {\n  bucket = "x"\n}\n', 'text/plain');
    expect(hcl.statusCode).toBe(201);
    expect(hcl.json()).toMatchObject({ passed: false, exitCode: 1, resourceCount: 0, findingCount: 0 });
    expect((hcl.json() as IacScanDetail).errors[0]).toMatch(/^main\.tf: Terraform source is not scanned; submit the plan/);
    const junk = await post('just some notes', 'text/plain');
    expect(junk.json()).toMatchObject({ passed: false, exitCode: 1 });
    expect((junk.json() as IacScanDetail).errors[0]).toMatch(/unrecognized format/);
    expect((await post('just some notes', 'text/plain', '?failOn=none')).json()).toMatchObject({ passed: true, exitCode: 0 });

    const { token: viewerKey } = await h.api<{ token: string }>('POST', '/api-keys', { name: 'Read only', role: 'viewer' });
    expect((await post(MANIFEST, 'application/yaml', '', viewerKey)).statusCode).toBe(403);
    expect((await post(MANIFEST, 'application/yaml', '', '')).statusCode).toBe(401);
  });

  it('accepts files in a JSON envelope and lists scans', async () => {
    const res = await h.apiRaw('POST', '/posture/iac/scans', { name: 'k8s manifests', files: [{ path: 'deploy/api.yaml', content: MANIFEST }], failOn: 'critical' }, responder.cookie);
    expect(res.statusCode).toBe(201);
    const scan = res.json() as IacScanDetail;
    expect(scan).toMatchObject({ name: 'k8s manifests', passed: false, exitCode: 1, failOn: 'critical' });

    expect((await h.apiRaw('POST', '/posture/iac/scans', { files: [] })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/posture/iac/scans', { files: [{ path: 'a.yaml', content: MANIFEST }], failOn: 'sometimes' })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/posture/iac/scans', { files: [{ path: 'a.yaml', content: MANIFEST }] }, viewer.cookie)).statusCode).toBe(403);

    const list = await h.api<IacScanSummary[]>('GET', '/posture/iac/scans', undefined, viewer.cookie);
    expect(list[0]!.id).toBe(scan.id);
    expect(list.map((s) => s.name)).toContain('acme/infrastructure #482');
    expect((await h.api<IacScanDetail>('GET', `/posture/iac/scans/${scan.id}`)).findings.length).toBe(scan.findingCount);
  });
});

describe('accounts, settings and access', () => {
  it('releases pages while an account is disabled and pages again after it is re-enabled and scanned', async () => {
    const off = await h.api<PostureAccount>('PATCH', `/posture/accounts/${account.aws}`, { enabled: false });
    expect(off).toMatchObject({ enabled: false, status: 'disabled' });
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toEqual([]);
    expect((await findings({ provider: 'aws' })).total).toBe(0);
    expect((await h.apiRaw('POST', `/posture/accounts/${account.aws}/scan`)).statusCode).toBe(400);

    const on = await h.api<PostureAccount>('PATCH', `/posture/accounts/${account.aws}`, { enabled: true, owner: 'cloud-platform', serviceId: null });
    expect(on).toMatchObject({ enabled: true, status: 'pending', owner: 'cloud-platform' });
    expect(on.nextScanAt).not.toBeNull();
    expect((await h.apiRaw('PATCH', `/posture/accounts/${account.aws}`, { serviceId: RANDOM_UUID })).statusCode).toBe(400);

    const scan = await h.apiRaw('POST', `/posture/accounts/${account.aws}/scan`, undefined, responder.cookie);
    expect([200, 202]).toContain(scan.statusCode);
    await waitForScan(account.aws!);
    expect((await h.api<PostureAccount>('GET', `/posture/accounts/${account.aws}`)).status).toBe('ok');
    expect((await findings({ provider: 'aws' })).total).toBeGreaterThan(0);
    expect(await openPages('aws-s3-public', pii.resource.resourceId)).toHaveLength(1);
    const scans = await h.api<PostureScan[]>('GET', `/posture/scans?account=${account.aws}`);
    expect(scans[0]).toMatchObject({ trigger: 'manual', status: 'ok' });
  }, 120_000);

  it('validates settings', async () => {
    expect(await h.api<PostureSettings>('GET', '/posture/settings', undefined, viewer.cookie)).toMatchObject({
      scanIntervalMinutes: 360,
      notifyMinSeverity: 'high',
      pageMinSeverity: 'critical',
      digestHour: 8,
      snapshotRetentionDays: 90,
      defaultServiceId: null,
    });
    for (const bad of [{ scanIntervalMinutes: 5 }, { digestHour: 24 }, { bogus: true }, { defaultServiceId: RANDOM_UUID }, { channelIds: [RANDOM_UUID] }, { pageMinSeverity: 'urgent' }]) {
      expect((await h.apiRaw('PUT', '/posture/settings', bad)).statusCode).toBe(400);
    }
    expect(await h.api('PUT', '/posture/settings', { scanIntervalMinutes: 120, defaultServiceId: checkoutId, digestHour: 9 })).toMatchObject({
      scanIntervalMinutes: 120,
      defaultServiceId: checkoutId,
      digestHour: 9,
    });
    expect(await h.api('PUT', '/posture/settings', { scanIntervalMinutes: 360, defaultServiceId: null, digestHour: 8 })).toMatchObject({ defaultServiceId: null });
  });

  it('enforces roles', async () => {
    const as = (cookie: string, method: string, path: string, body?: unknown) => h.apiRaw(method, path, body, cookie).then((r) => r.statusCode);
    expect(await as(viewer.cookie, 'GET', '/posture/overview')).toBe(200);
    expect(await as(viewer.cookie, 'GET', '/posture/compliance/soc2/report')).toBe(200);
    expect(await as(viewer.cookie, 'POST', '/posture/findings/mute', { ids: [pii.id], reason: 'nope' })).toBe(403);
    expect(await as(viewer.cookie, 'POST', '/posture/findings/unmute', { ids: [pii.id] })).toBe(403);
    expect(await as(viewer.cookie, 'PATCH', '/posture/rules/aws-s3-public', { enabled: false })).toBe(403);
    expect(await as(viewer.cookie, 'POST', `/posture/accounts/${account.gcp}/scan`)).toBe(403);
    expect(await as(responder.cookie, 'PUT', '/posture/settings', { digestHour: 9 })).toBe(403);
    expect(await as(responder.cookie, 'PATCH', `/posture/accounts/${account.gcp}`, { owner: 'data' })).toBe(403);
    expect(await as(responder.cookie, 'POST', '/posture/findings/mute', {})).toBe(400);
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/posture/overview' })).statusCode).toBe(401);
    expect((await detail(pii.id)).state).toBe('open');
  });
});
