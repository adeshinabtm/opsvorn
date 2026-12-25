// Rightsizing over HTTP on the synthetic shop fleet: runs, recommendations and patches, apply and
// post-apply verification that pages on a regression, revert, pull requests through a fake GitHub,
// dismissals, policies, settings, manifest and repository snapshots, and roles.
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, changeEvents, rightsizingSettings, rightsizingSnapshots } from '../src/db/schema';
import { setGithubFetch } from '../src/telemetry/optimization/apply';
import { installSyntheticFleets } from '../src/telemetry/optimization/overlay';
import { setPriceSource, staticPricer } from '../src/telemetry/optimization/pricing';
import { shopFleet, type SynthFleet, type SynthWorkload } from '../src/telemetry/optimization/synthetic';
import { verifyChange } from '../src/telemetry/optimization/verify';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const HOUR = 3_600_000;
const MiB = 2 ** 20;
const NOW = Date.now();
const RUN_TIMEOUT = 90_000;

let h: Harness;
let fleet: SynthFleet;
let restore: () => void;
let viewer: { id: string; cookie: string };
let responder: { id: string; cookie: string };

const workload = (name: string): SynthWorkload => {
  const w = fleet.workloads.find((x) => x.name === name);
  if (!w) throw new Error(`no synthetic workload ${name}`);
  return w;
};

async function recs(): Promise<Json[]> {
  const res = await h.api<{ workloads: Json[] }>('GET', '/optimization/workloads?status=all&limit=500');
  return res.workloads;
}

async function rec(name: string, namespace?: string): Promise<Json> {
  const found = (await recs()).find((w) => w.name === name && (!namespace || w.namespace === namespace));
  if (!found) throw new Error(`no recommendation for ${name}`);
  return found;
}

async function run(cookie = responder.cookie): Promise<Json> {
  const res = await h.apiRaw('POST', '/optimization/run', {}, cookie);
  expect(res.statusCode).toBe(200);
  return res.json();
}

beforeAll(async () => {
  fleet = shopFleet({ now: NOW });
  restore = installSyntheticFleets([fleet]);
  // List prices only: the bill-backed price source has nothing to read in a fresh database anyway.
  setPriceSource({ name: 'test-list', prepare: async () => staticPricer() });
  h = await bootIntake();
  viewer = await h.addUser('Vera', 'viewer');
  responder = await h.addUser('Rory', 'responder');
}, 60_000);

afterAll(async () => {
  restore?.();
  setPriceSource(null);
  setGithubFetch(null);
  await h?.close();
});

describe('rightsizing API', () => {
  it('recommends container, scaling and node changes for the shop fleet', async () => {
    const r = await run();
    expect(r.status).toBe('ok');
    expect(r.trigger).toBe('manual');
    expect(r.workloads).toBe(14);
    expect(r.nodes).toBe(14);
    expect(r.sources).toContain('synthetic');
    expect(r.sources).toContain('test-list');

    const all = await recs();
    expect(all).toHaveLength(14);
    const by = (name: string) => all.find((w) => w.name === name)!;

    const checkout = by('checkout');
    expect(checkout.action).toBe('downsize');
    expect(checkout.containers[0].current.requests.cpu).toBe(8);
    expect(checkout.containers[0].recommended.requests.cpu).toBe(2);
    expect(checkout.cost.savings).toBeGreaterThan(2000);
    expect(checkout.cost.savings).toBeLessThan(2600);

    const payments = by('payments');
    expect(payments.action).toBe('upsize');
    expect(payments.risk).toBe('high');
    expect(payments.containers[0].ooms).toBe(3);
    expect(payments.containers[0].recommended.requests.memory).toBe(720 * MiB);
    expect(payments.containers[0].recommended.limits.memory).toBe(864 * MiB);
    expect(payments.containers[0].guardrails.map((g: Json) => g.kind)).toContain('oom');
    expect(payments.cost.savings).toBeLessThan(0);

    const ledger = by('batch-ledger-export');
    expect(ledger.action).toBe('idle');
    expect(ledger.idle.days).toBeGreaterThanOrEqual(9);
    expect(ledger.replicas.recommended).toBe(0);

    const web = by('web-frontend');
    expect(web.scaling.kind).toBe('over_replicated');
    expect(web.scaling.recommendedReplicas).toBe(7);

    const cart = by('cart');
    expect(cart.action).toBe('none');
    expect(cart.scaling.kind).toBe('hpa_target');
    expect(cart.scaling.hpa.recommendedTargetCpu).toBe(75);

    expect(by('kafka').action).toBe('none');
    expect(by('search-reindex').kind).toBe('CronJob');
    expect(by('search-reindex').containers[0].recommended.requests.memory).toBeLessThan(12 * 1024 * MiB);

    const nodes = await h.api('GET', '/optimization/nodes', undefined, viewer.cookie);
    const batch = nodes.pools.find((p: Json) => p.pool === 'batch');
    expect(batch.nodes).toBe(4);
    expect(batch.packing).toBeGreaterThan(0.28);
    expect(batch.packing).toBeLessThan(0.34);
    expect(batch.idleNodes).toBe(2);
    expect(batch.savings).toBeGreaterThan(0);
    const idle = nodes.nodes.filter((n: Json) => n.state === 'idle').map((n: Json) => n.name);
    expect(idle.sort()).toEqual(['batch-spot-03', 'batch-spot-04']);
    expect(nodes.pools.find((p: Json) => p.pool === 'general').consolidation).toBeNull();

    const ov = await h.api('GET', '/optimization/overview', undefined, viewer.cookie);
    expect(ov.lastRun.id).toBe(r.id);
    expect(ov.workloads).toBe(14);
    expect(ov.idleNodes).toBe(2);
    expect(ov.highRisk).toBeGreaterThanOrEqual(1);
    expect(ov.idle).toBeGreaterThanOrEqual(1);
    expect(ov.potentialSavings).toBeGreaterThan(2500);
    expect(ov.top[0].name).toBe('checkout');
    expect(ov.atRisk.map((w: Json) => w.name)).toContain('payments');
    expect(ov.clusters).toEqual(['shop-prod']);

    const runs = await h.api('GET', '/optimization/runs', undefined, viewer.cookie);
    expect(runs.runs[0].id).toBe(r.id);
  }, RUN_TIMEOUT);

  it('filters workloads and renders their profile and patches', async () => {
    const down = await h.api('GET', '/optimization/workloads?action=downsize');
    expect(down.workloads.map((w: Json) => w.name)).toContain('checkout');
    expect(down.workloads.every((w: Json) => w.action === 'downsize')).toBe(true);
    expect((await h.api('GET', '/optimization/workloads?q=checko')).workloads.map((w: Json) => w.name)).toEqual(['checkout']);
    const finance = await h.api('GET', '/optimization/workloads?namespace=finance&sort=name');
    expect(finance.workloads.map((w: Json) => w.name)).toEqual(['batch-ledger-export', 'ledger-reconcile']);
    expect(finance.namespaces).toEqual(expect.arrayContaining(['data', 'finance', 'opsvorn', 'shop']));
    const rank = { high: 3, medium: 2, low: 1 } as Record<string, number>;
    const byRisk = (await h.api('GET', '/optimization/workloads?sort=risk')).workloads.map((w: Json) => rank[w.risk]!);
    expect(byRisk[0]).toBe(3);
    expect(byRisk).toEqual([...byRisk].sort((a: number, b: number) => b - a));
    expect((await h.api('GET', '/optimization/workloads?risk=high')).workloads.map((w: Json) => w.name)).toContain('payments');
    expect((await h.api('GET', '/optimization/workloads?action=idle,upsize&sort=name')).workloads.map((w: Json) => w.name)).toEqual(['batch-ledger-export', 'payments']);
    expect((await h.apiRaw('GET', '/optimization/workloads?sort=nope')).statusCode).toBe(400);

    const payments = await rec('payments');
    const detail = await h.api('GET', `/optimization/workloads/${payments.id}`, undefined, viewer.cookie);
    expect(detail.recommendation.id).toBe(payments.id);
    const profile = detail.profile.containers[0];
    expect(profile.name).toBe('payments');
    expect(profile.cpu.length).toBeGreaterThan(300);
    expect(profile.memory.length).toBeGreaterThan(300);
    expect(profile.specs[0].requests.memory).toBe(512 * MiB);
    expect(detail.profile.markers.filter((m: Json) => m.kind === 'oom')).toHaveLength(3);

    const checkout = await rec('checkout');
    const patch = async (format: string) => (await h.api('GET', `/optimization/workloads/${checkout.id}/patch?format=${format}`, undefined, viewer.cookie)) as Json;
    const kubectl = await patch('kubectl');
    expect(kubectl.filename).toBe('shop-checkout-kubectl.sh');
    expect(kubectl.content).toContain('kubectl -n shop set resources deployment/checkout -c checkout --requests=cpu=2,');
    expect((await patch('helm')).content).toContain('resources:');
    expect((await patch('vpa')).content).toContain('kind: VerticalPodAutoscaler');
    expect((await patch('patch')).content).toMatch(/^spec:/m);
    expect((await h.apiRaw('GET', `/optimization/workloads/${checkout.id}/patch?format=docx`)).statusCode).toBe(400);
    expect((await h.apiRaw('GET', '/optimization/workloads/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);

    const kafka = await rec('kafka');
    const none = await h.apiRaw('POST', `/optimization/workloads/${kafka.id}/apply`, { method: 'kubectl' }, responder.cookie);
    expect(none.statusCode).toBe(400);
  });

  it('applies a recommendation, records a change event and verifies it ok', async () => {
    const search = await rec('search');
    expect(search.action).toBe('downsize');
    const res = await h.apiRaw('POST', `/optimization/workloads/${search.id}/apply`, { method: 'kubectl', note: 'Rolled out by hand' }, responder.cookie);
    expect(res.statusCode).toBe(201);
    const change = res.json();
    expect(change.status).toBe('applied');
    expect(change.method).toBe('kubectl');
    expect(change.verification.status).toBe('watching');
    expect(change.appliedBy).toBe('Rory');
    expect(change.containers[0].before.requests.cpu).toBe(4);
    expect(change.containers[0].after.requests.cpu).toBe(search.containers[0].recommended.requests.cpu);
    expect(change.artifact).toContain('set resources deployment/search');
    expect(change.monthlySavings).toBeCloseTo(search.cost.savings, 2);

    const again = await h.apiRaw('POST', `/optimization/workloads/${search.id}/apply`, { method: 'manual' }, responder.cookie);
    expect(again.statusCode).toBe(409);

    const events = await h.opsvorn.ctx.db.select().from(changeEvents).where(eq(changeEvents.source, 'rightsizing'));
    const event = events.find((e) => e.title === 'Rightsized Deployment shop/search');
    expect(event).toBeTruthy();
    expect(event!.kind).toBe('config');
    expect(event!.service).toBe('search');
    expect(event!.text).toContain('search:');

    const appliedAt = Date.parse(change.appliedAt);
    const early = await verifyChange(h.opsvorn.ctx, change.id, appliedAt + 5 * 60_000);
    expect(early.verification.status).toBe('watching');
    // Close to a full day before and after, so the daily traffic cycle cancels out.
    const midway = await verifyChange(h.opsvorn.ctx, change.id, appliedAt + 23.5 * HOUR);
    expect(midway.verification.status).toBe('watching');
    expect(midway.verification.checks.map((c) => c.key)).toEqual(expect.arrayContaining(['oom', 'throttling', 'restarts', 'latency_p95', 'error_rate']));
    const done = await verifyChange(h.opsvorn.ctx, change.id, appliedAt + 25 * HOUR);
    expect(done.verification.status).toBe('ok');
    expect(done.verification.verdict).toMatch(/^Verified/);
    expect(done.alertId).toBeNull();

    const listed = await h.api('GET', '/optimization/changes?verify=ok', undefined, viewer.cookie);
    expect(listed.changes.map((c: Json) => c.id)).toEqual([change.id]);

    await run();
    const after = await rec('search');
    expect(after.status).toBe('applied');
    expect(after.appliedAt).toBeTruthy();
    const detail = await h.api('GET', `/optimization/workloads/${after.id}`);
    expect(detail.changes[0].id).toBe(change.id);
    expect(detail.profile.markers.some((m: Json) => m.kind === 'change')).toBe(true);
  }, RUN_TIMEOUT);

  it('pages the workload’s on-call service when a change regresses, and reverts it', async () => {
    const service = await h.api('POST', '/services', { name: 'Checkout' });
    const checkout = await rec('checkout');
    const res = await h.apiRaw('POST', `/optimization/workloads/${checkout.id}/apply`, { method: 'patch' }, responder.cookie);
    expect(res.statusCode).toBe(201);
    const change = res.json();
    const appliedAt = Date.parse(change.appliedAt);

    const container = workload('checkout').containers[0]!;
    const ooms = container.ooms;
    container.ooms = [appliedAt + 2 * HOUR];
    try {
      const verdict = await verifyChange(h.opsvorn.ctx, change.id, appliedAt + 3 * HOUR);
      expect(verdict.verification.status).toBe('regressed');
      const oom = verdict.verification.checks.find((c) => c.key === 'oom')!;
      expect(oom).toMatchObject({ before: 0, after: 1, regressed: true });
      expect(verdict.alertId).toBeTypeOf('number');

      const [alert] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, verdict.alertId!));
      expect(alert!.dedupKey).toBe('rightsizing:shop-prod/shop/checkout');
      expect(alert!.serviceId).toBe(service.id);
      expect(alert!.status).toBe('triggered');
      expect(alert!.source).toBe('rightsizing');
      expect(alert!.severity).toBe('high');
      expect(alert!.summary).toContain('Deployment shop/checkout');
      expect(alert!.details).toContain('OOM kills');

      // A verdict is final: re-checking neither changes it nor pages again.
      const recheck = await h.api('POST', `/optimization/changes/${change.id}/verify`, {}, responder.cookie);
      expect(recheck.verification.status).toBe('regressed');
      const open = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, 'rightsizing:shop-prod/shop/checkout'));
      expect(open).toHaveLength(1);

      const overview = await h.api('GET', '/optimization/overview');
      expect(overview.changes.regressed).toBe(1);

      const reverted = await h.apiRaw('POST', `/optimization/changes/${change.id}/revert`, { note: 'OOM kills after the change' }, responder.cookie);
      expect(reverted.statusCode).toBe(201);
      const revert = reverted.json();
      expect(revert.revertOf).toBe(change.id);
      expect(revert.status).toBe('applied');
      expect(revert.verification.status).toBe('skipped');
      expect(revert.monthlySavings).toBeCloseTo(-change.monthlySavings, 2);
      expect(revert.containers[0].after.requests.cpu).toBe(8);
      expect(revert.artifact).toContain('kubectl -n shop set resources deployment/checkout -c checkout --requests=cpu=8,memory=8Gi');

      const original = await h.api('GET', `/optimization/changes/${change.id}`);
      expect(original.status).toBe('reverted');
      expect(original.revertedBy).toBe(revert.id);
      expect((await h.apiRaw('POST', `/optimization/changes/${change.id}/revert`, {}, responder.cookie)).statusCode).toBe(409);
      expect((await h.apiRaw('POST', `/optimization/changes/${revert.id}/revert`, {}, responder.cookie)).statusCode).toBe(409);

      const [resolved] = await h.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.id, verdict.alertId!));
      expect(resolved!.status).toBe('resolved');
      expect((await rec('checkout')).status).toBe('open');

      const events = await h.opsvorn.ctx.db.select().from(changeEvents).where(eq(changeEvents.source, 'rightsizing'));
      expect(events.map((e) => e.title)).toContain('Reverted rightsizing of Deployment shop/checkout');
    } finally {
      container.ooms = ooms;
    }
  });

  it('calls a verification inconclusive when the workload stops reporting', async () => {
    const web = await rec('web-frontend');
    const change = (await h.api('POST', `/optimization/workloads/${web.id}/apply`, { method: 'helm' }, responder.cookie)) as Json;
    expect(change.replicas).toEqual({ before: 12, after: 7 });
    expect(change.artifact).toContain('replicaCount: 7');
    const appliedAt = Date.parse(change.appliedAt);
    const w = workload('web-frontend');
    w.active = (t) => t < appliedAt;
    try {
      const verdict = await verifyChange(h.opsvorn.ctx, change.id, appliedAt + 25 * HOUR);
      expect(verdict.verification.status).toBe('insufficient_data');
      expect(verdict.verification.verdict).toMatch(/^Inconclusive/);
      expect(verdict.alertId).toBeNull();
    } finally {
      delete w.active;
    }
  });

  it('drafts and opens a pull request that edits the uploaded manifest', async () => {
    const payments = await rec('payments');
    const draft = (await h.api('POST', `/optimization/workloads/${payments.id}/pull-request`, {}, responder.cookie)) as Json;
    expect(draft.change).toBeNull();
    expect(draft.snapshot).toBeNull();
    expect(draft.pullRequest.provider).toBe('draft');
    expect(draft.pullRequest.branch).toBe('rightsizing/shop-payments');
    expect(draft.pullRequest.title).toMatch(/^rightsizing: raise shop\/payments( \(\+\$[\d,]+\/mo\))?$/);
    expect(draft.pullRequest.warnings[0]).toMatch(/^No repository snapshot uploaded/);
    expect(draft.pullRequest.files.map((f: Json) => f.path)).toEqual(['rightsizing/shop-prod/shop/deployment-payments.patch.yaml']);

    const manifest = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: payments',
      '  namespace: shop',
      'spec:',
      '  replicas: 4',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: payments',
      '          image: ghcr.io/acme/payments:5.2.0',
      '          resources:',
      '            requests:',
      '              cpu: 500m',
      '              memory: 512Mi # sized for the old card vault',
      '            limits:',
      '              cpu: "1"',
      '              memory: 512Mi',
      '',
    ].join('\n');
    const snap = await h.apiRaw('POST', '/optimization/snapshots', {
      kind: 'repo',
      name: 'acme/deploy@main',
      files: [
        { path: 'k8s/payments/deployment.yaml', content: manifest },
        { path: 'README.md', content: '# deploy\n' },
      ],
    });
    expect(snap.statusCode).toBe(201);
    expect(snap.json().snapshot).toMatchObject({ kind: 'repo', files: 2 });

    const preview = (await h.api('POST', `/optimization/workloads/${payments.id}/pull-request`, { open: false }, responder.cookie)) as Json;
    expect(preview.snapshot).toBe('acme/deploy@main');
    expect(preview.pullRequest.warnings).toEqual([]);
    expect(preview.pullRequest.files).toHaveLength(1);
    const file = preview.pullRequest.files[0];
    expect(file.path).toBe('k8s/payments/deployment.yaml');
    expect(file.before).toBe(manifest);
    expect(file.after).toContain('memory: 720Mi # sized for the old card vault');
    expect(file.after).toContain('memory: 864Mi');
    expect(file.after).toContain('image: ghcr.io/acme/payments:5.2.0');

    // GitHub: a token is stored sealed and never returned.
    const saved = await h.api('PUT', '/optimization/settings', {
      pullRequest: { provider: 'github', apiUrl: 'http://127.0.0.1:9/api', repo: 'acme/deploy' },
      githubToken: 'ghp_secret',
    });
    expect(saved.pullRequest).toMatchObject({ provider: 'github', repo: 'acme/deploy', baseBranch: 'main', tokenSet: true });
    const settings = await h.apiRaw('GET', '/optimization/settings', undefined, viewer.cookie);
    expect(settings.body).not.toContain('ghp_secret');
    const [row] = await h.opsvorn.ctx.db.select().from(rightsizingSettings);
    expect(row!.githubToken).toBeTruthy();
    expect(row!.githubToken).not.toContain('ghp_secret');

    const calls: Array<{ method: string; path: string; auth: string | undefined; body: Json | null }> = [];
    const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    setGithubFetch((async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
      const method = init?.method ?? 'GET';
      const path = String(input).replace('http://127.0.0.1:9/api/repos/acme/deploy', '');
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Json) : null;
      calls.push({ method, path, auth: init?.headers?.authorization, body });
      if (method === 'GET' && path === '/git/ref/heads/main') return json(200, { object: { sha: 'base-sha' } });
      if (method === 'GET' && path.startsWith('/git/ref/heads/')) return json(404, { message: 'Not Found' });
      if (method === 'POST' && path === '/git/refs') return json(201, { ref: body?.ref });
      if (method === 'GET' && path.startsWith('/contents/')) return json(200, { sha: 'file-sha' });
      if (method === 'PUT' && path.startsWith('/contents/')) return json(200, { content: { sha: 'new-sha' } });
      if (method === 'POST' && path === '/pulls') return json(201, { html_url: 'https://github.example/acme/deploy/pull/42', number: 42 });
      return json(500, { message: `unexpected ${method} ${path}` });
    }) as unknown as typeof fetch);

    const opened = await h.apiRaw('POST', `/optimization/workloads/${payments.id}/pull-request`, { open: true }, responder.cookie);
    expect(opened.statusCode).toBe(201);
    const result = opened.json();
    expect(result.pullRequest).toMatchObject({ provider: 'github', url: 'https://github.example/acme/deploy/pull/42', number: 42 });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /git/ref/heads/main',
      'GET /git/ref/heads/rightsizing/shop-payments',
      'POST /git/refs',
      'GET /contents/k8s/payments/deployment.yaml?ref=rightsizing%2Fshop-payments',
      'PUT /contents/k8s/payments/deployment.yaml',
      'POST /pulls',
    ]);
    expect(calls.every((c) => c.auth === 'Bearer ghp_secret')).toBe(true);
    expect(calls[2]!.body).toEqual({ ref: 'refs/heads/rightsizing/shop-payments', sha: 'base-sha' });
    const put = calls[4]!.body!;
    expect(put.sha).toBe('file-sha');
    expect(put.branch).toBe('rightsizing/shop-payments');
    expect(Buffer.from(put.content, 'base64').toString('utf8')).toBe(file.after);
    expect(calls[5]!.body).toMatchObject({ head: 'rightsizing/shop-payments', base: 'main', title: result.pullRequest.title });

    const proposed = result.change;
    expect(proposed.status).toBe('proposed');
    expect(proposed.method).toBe('pull_request');
    expect(proposed.verification.status).toBe('skipped');
    expect((await rec('payments')).status).toBe('open');

    setGithubFetch((async () => json(401, { message: 'Bad credentials' })) as unknown as typeof fetch);
    const denied = await h.apiRaw('POST', `/optimization/workloads/${payments.id}/pull-request`, { open: true }, responder.cookie);
    expect(denied.statusCode).toBe(502);
    expect(denied.body).toContain('Bad credentials');
    setGithubFetch(null);

    const marked = await h.api('POST', `/optimization/changes/${proposed.id}/mark-applied`, {}, responder.cookie);
    expect(marked.status).toBe('applied');
    expect(marked.verification.status).toBe('watching');
    expect((await rec('payments')).status).toBe('applied');
    expect((await h.apiRaw('POST', `/optimization/changes/${proposed.id}/mark-applied`, {}, responder.cookie)).statusCode).toBe(409);

    await h.api('PUT', '/optimization/settings', { pullRequest: { provider: 'draft' }, githubToken: null });
    expect((await h.api('GET', '/optimization/settings')).pullRequest.tokenSet).toBe(false);
  });

  it('keeps a dismissal across runs until it is reopened', async () => {
    const agent = await rec('opsvorn-k8s-node');
    expect(agent.kind).toBe('DaemonSet');
    expect(agent.action).toBe('downsize');
    const dismissed = await h.api('POST', `/optimization/workloads/${agent.id}/dismiss`, { reason: 'Agent sizing is managed upstream' }, responder.cookie);
    expect(dismissed.status).toBe('dismissed');
    expect(dismissed.dismissReason).toBe('Agent sizing is managed upstream');

    await run();
    const after = await rec('opsvorn-k8s-node');
    expect(after.status).toBe('dismissed');
    expect(after.dismissReason).toBe('Agent sizing is managed upstream');
    expect((await h.api('GET', '/optimization/workloads?status=dismissed')).workloads.map((w: Json) => w.name)).toEqual(['opsvorn-k8s-node']);

    const reopened = await h.api('POST', `/optimization/workloads/${agent.id}/reopen`, {}, responder.cookie);
    expect(reopened.status).toBe('open');
    expect(reopened.dismissReason).toBeNull();
  }, RUN_TIMEOUT);

  it('previews, applies and removes policies', async () => {
    const preview = await h.api('POST', '/optimization/policies/preview', { match: { namespaces: ['fin*'] } }, viewer.cookie);
    expect(preview.matched).toBe(2);
    expect(preview.total).toBe(14);
    expect(preview.sample.map((w: Json) => w.name).sort()).toEqual(['batch-ledger-export', 'ledger-reconcile']);

    const created = await h.apiRaw('POST', '/optimization/policies', { name: 'Leave data stores alone', match: { namespaces: ['data'] }, exclude: true }, responder.cookie);
    expect(created.statusCode).toBe(201);
    const policy = created.json();
    expect(policy).toMatchObject({ name: 'Leave data stores alone', enabled: true, exclude: true, autoApply: 'off', mode: null });
    expect((await h.apiRaw('POST', '/optimization/policies', { match: {} }, responder.cookie)).statusCode).toBe(400);

    await run();
    const kafka = await rec('kafka');
    expect(kafka.action).toBe('excluded');
    expect(kafka.policyId).toBe(policy.id);
    expect(kafka.policyName).toBe('Leave data stores alone');
    expect((await h.apiRaw('POST', `/optimization/workloads/${kafka.id}/pull-request`, {}, responder.cookie)).statusCode).toBe(400);

    const updated = await h.api('PUT', `/optimization/policies/${policy.id}`, { name: 'Data stores: performance', match: { namespaces: ['data'] }, mode: 'performance' }, responder.cookie);
    expect(updated).toMatchObject({ name: 'Data stores: performance', exclude: false, mode: 'performance' });
    expect((await h.api('GET', '/optimization/policies', undefined, viewer.cookie)).policies).toHaveLength(1);

    expect((await h.apiRaw('POST', '/optimization/policies', { name: 'Nope' }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `/optimization/policies/${policy.id}`, undefined, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('DELETE', `/optimization/policies/${policy.id}`, undefined, responder.cookie)).statusCode).toBe(204);
    expect((await h.apiRaw('DELETE', `/optimization/policies/${policy.id}`, undefined, responder.cookie)).statusCode).toBe(404);
  }, RUN_TIMEOUT);

  it('validates settings and keeps them for admins', async () => {
    expect((await h.apiRaw('PUT', '/optimization/settings', { mode: 'cost' }, responder.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PUT', '/optimization/settings', { windowDays: 7, minDataDays: 10 })).statusCode).toBe(400);
    expect((await h.apiRaw('PUT', '/optimization/settings', { alertServiceId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(400);
    expect((await h.apiRaw('PUT', '/optimization/settings', { channelIds: ['00000000-0000-4000-8000-000000000000'] })).statusCode).toBe(400);
    expect((await h.apiRaw('PUT', '/optimization/settings', { pullRequest: { apiUrl: 'ftp://example.com' } })).statusCode).toBe(400);
    expect((await h.apiRaw('PUT', '/optimization/settings', { pullRequest: { repo: 'not a repo' } })).statusCode).toBe(400);

    const saved = await h.api('PUT', '/optimization/settings', { mode: 'performance', verificationHours: 48, minChangePct: 5 });
    expect(saved).toMatchObject({ mode: 'performance', verificationHours: 48, minChangePct: 5, windowDays: 14, minDataDays: 7 });
    const read = await h.api('GET', '/optimization/settings', undefined, viewer.cookie);
    expect(read).toMatchObject({ mode: 'performance', verificationHours: 48 });
    await h.api('PUT', '/optimization/settings', { mode: 'balanced', verificationHours: 24, minChangePct: 10 });
  });

  it('enforces roles', async () => {
    const checkout = await rec('checkout');
    for (const path of ['/optimization/overview', '/optimization/workloads', `/optimization/workloads/${checkout.id}`, '/optimization/nodes', '/optimization/changes', '/optimization/policies', '/optimization/settings', '/optimization/snapshots']) {
      expect((await h.apiRaw('GET', path, undefined, viewer.cookie)).statusCode, path).toBe(200);
    }
    const denied: Array<[string, string, unknown]> = [
      ['POST', '/optimization/run', {}],
      ['POST', `/optimization/workloads/${checkout.id}/apply`, { method: 'manual' }],
      ['POST', `/optimization/workloads/${checkout.id}/pull-request`, { open: true }],
      ['POST', `/optimization/workloads/${checkout.id}/dismiss`, {}],
      ['PUT', '/optimization/settings', { mode: 'cost' }],
      ['POST', '/optimization/snapshots', { kind: 'repo', files: [{ path: 'a.yaml', content: 'a: 1' }] }],
    ];
    for (const [method, path, body] of denied) {
      expect((await h.apiRaw(method, path, body, viewer.cookie)).statusCode, `${method} ${path}`).toBe(403);
    }
    const anonymous = await h.opsvorn.app.inject({ method: 'GET', url: '/api/v1/optimization/overview' });
    expect(anonymous.statusCode).toBe(401);
  });

  it('stores scrubbed manifest snapshots as an inventory', async () => {
    const lastApplied = JSON.stringify({ spec: { template: { spec: { containers: [{ name: 'billing', env: [{ name: 'DB_PASSWORD', value: 'hunter2' }] }] } } } });
    const content = {
      apiVersion: 'v1',
      kind: 'List',
      items: [
        {
          apiVersion: 'apps/v1',
          kind: 'Deployment',
          metadata: {
            name: 'billing',
            namespace: 'erp',
            labels: { app: 'billing' },
            annotations: { 'kubectl.kubernetes.io/last-applied-configuration': lastApplied, team: 'erp' },
            managedFields: [{ manager: 'kubectl', operation: 'Update', fieldsV1: { 'f:spec': {} } }],
          },
          spec: {
            replicas: 3,
            template: {
              metadata: { labels: { app: 'billing' } },
              spec: {
                initContainers: [{ name: 'migrate', image: 'ghcr.io/acme/billing:1.0.0', args: ['--password=hunter2'] }],
                containers: [
                  {
                    name: 'billing',
                    image: 'ghcr.io/acme/billing:1.0.0',
                    command: ['billing', '--db-password', 'hunter2'],
                    env: [{ name: 'DB_PASSWORD', value: 'hunter2' }],
                    envFrom: [{ secretRef: { name: 'billing' } }],
                    resources: { requests: { cpu: '2', memory: '4Gi' }, limits: { memory: '4Gi' } },
                  },
                ],
              },
            },
          },
        },
        { apiVersion: 'v1', kind: 'Secret', metadata: { name: 'billing', namespace: 'erp' }, data: { password: 'aHVudGVyMg==' } },
        { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'billing', namespace: 'erp' }, data: { DB_PASSWORD: 'hunter2' } },
        {
          apiVersion: 'v1',
          kind: 'Node',
          metadata: { name: 'erp-node-1', labels: { 'node.kubernetes.io/instance-type': 'm6i.2xlarge', 'eks.amazonaws.com/nodegroup': 'erp' } },
          spec: { providerID: 'aws:///us-east-1a/i-0123456789abcdef0' },
          status: { capacity: { cpu: '8', memory: '32Gi' }, allocatable: { cpu: '7910m', memory: '30Gi' } },
        },
      ],
    };
    expect((await h.apiRaw('POST', '/optimization/snapshots', { kind: 'manifests', cluster: 'erp-prod', content }, responder.cookie)).statusCode).toBe(403);
    const res = await h.apiRaw('POST', '/optimization/snapshots', { kind: 'manifests', cluster: 'erp-prod', content });
    expect(res.statusCode).toBe(201);
    const { snapshot, summary } = res.json();
    expect(snapshot).toMatchObject({ kind: 'manifests', cluster: 'erp-prod', objects: 2 });
    expect(summary).toMatchObject({ dropped: 2, workloads: 1, nodes: 1 });

    const [stored] = await h.opsvorn.ctx.db.select().from(rightsizingSnapshots).where(eq(rightsizingSnapshots.id, snapshot.id));
    const text = JSON.stringify(stored!.content);
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('aHVudGVyMg==');
    expect(text).not.toContain('managedFields');
    expect(text).toContain('"team":"erp"');

    const files = await h.api('GET', `/optimization/snapshots/${snapshot.id}`, undefined, viewer.cookie);
    expect(files.files.map((f: Json) => f.path)).toEqual(['Deployment/erp/billing', 'Node/erp-node-1']);

    const bad = await h.apiRaw('POST', '/optimization/snapshots', { kind: 'repo', files: [{ path: 'k8s/../secrets.yaml', content: 'x: 1' }] });
    expect(bad.statusCode).toBe(400);
    const dup = await h.apiRaw('POST', '/optimization/snapshots', { kind: 'repo', files: [{ path: 'a.yaml', content: 'a: 1' }, { path: './a.yaml', content: 'a: 2' }] });
    expect(dup.statusCode).toBe(400);
    const empty = await h.apiRaw('POST', '/optimization/snapshots', { kind: 'manifests', cluster: 'erp-prod', content: { items: [{ kind: 'Secret', metadata: { name: 'x' } }] } });
    expect(empty.statusCode).toBe(400);

    try {
      const r = await run();
      expect(r.sources).toContain('snapshot:erp-prod');
      const billing = await rec('billing', 'erp');
      expect(billing.cluster).toBe('erp-prod');
      expect(billing.action).toBe('insufficient_data');
      expect(billing.containers[0].current.requests).toEqual({ cpu: 2, memory: 4 * 1024 * MiB });
      expect((await h.api('GET', '/optimization/workloads?cluster=shop-prod')).total).toBe(14);
    } finally {
      expect((await h.apiRaw('DELETE', `/optimization/snapshots/${snapshot.id}`)).statusCode).toBe(204);
    }
    expect((await h.apiRaw('GET', `/optimization/snapshots/${snapshot.id}`)).statusCode).toBe(404);
  }, RUN_TIMEOUT);
});
