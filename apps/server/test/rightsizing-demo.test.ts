// The rightsizing demo seed (scripts/demo-rightsizing.ts) on a fresh instance: the story it promises.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeRightsizingSeed, seedRightsizing, type RightsizingSeedResult } from '../scripts/demo-rightsizing';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const GiB = 2 ** 30;

let h: Harness;
let seeded: RightsizingSeedResult;
let workloads: Json[];
let changes: Json[];

const by = (name: string) => {
  const w = workloads.find((x) => x.name === name);
  if (!w) throw new Error(`no recommendation for ${name}`);
  return w;
};

beforeAll(async () => {
  h = await bootIntake();
  const me = await h.api<Json>('GET', '/auth/me');
  seeded = await seedRightsizing({ ctx: h.opsvorn.ctx, userId: me.id, userName: me.name });
  console.log(`rightsizing demo seed: ${seeded.ms} ms`);
  workloads = (await h.api<{ workloads: Json[] }>('GET', '/optimization/workloads?status=all&limit=500')).workloads;
  changes = (await h.api<{ changes: Json[] }>('GET', '/optimization/changes?limit=500')).changes;
}, 120_000);

afterAll(async () => {
  seeded?.restore();
  await h?.close();
});

describe('rightsizing demo seed', () => {
  it('analyses the shop cluster with three runs of history', async () => {
    expect(seeded.workloads).toBe(14);
    expect(seeded.nodes).toBe(14);
    expect(seeded.run.status).toBe('ok');
    expect(seeded.savings).toBeGreaterThan(2_000);
    const runs = (await h.api<{ runs: Json[] }>('GET', '/optimization/runs')).runs;
    expect(runs.filter((r) => r.trigger === 'demo' && r.status === 'ok')).toHaveLength(3);
    const detail = await h.api<{ history: Json[] }>('GET', `/optimization/workloads/${by('checkout').id}`);
    expect(detail.history).toHaveLength(3);
    const [first, second] = describeRightsizingSeed(seeded, 'http://opsvorn.test/optimization');
    expect(first).toMatch(/^\$[\d,.k]+\/mo to save across 14 workloads in shop-prod, 2 idle nodes \(http:\/\/opsvorn\.test\/optimization\)$/);
    expect(second).toContain('payments');
  });

  it('puts checkout first: CPU requested 4x what it uses', async () => {
    const checkout = by('checkout');
    expect(checkout.action).toBe('downsize');
    expect(checkout.containers[0].current.requests.cpu).toBe(8);
    expect(checkout.containers[0].recommended.requests.cpu).toBeGreaterThanOrEqual(1.5);
    expect(checkout.containers[0].recommended.requests.cpu).toBeLessThanOrEqual(2.5);
    const ov = await h.api<Json>('GET', '/optimization/overview');
    expect(ov.top[0].name).toBe('checkout');
    expect(ov.idleNodes).toBe(2);
    const batch = ov.pools.find((p: Json) => p.pool === 'batch');
    expect(batch.packing).toBeGreaterThan(0.28);
    expect(batch.packing).toBeLessThan(0.34);
  });

  it('raises payments memory after its OOM kills, with a draft pull request against the repository snapshot', () => {
    const payments = by('payments');
    expect(payments.action).toBe('upsize');
    expect(payments.risk).toBe('high');
    expect(payments.riskReasons.join(' ')).toMatch(/3 OOM kills/);
    expect(payments.containers[0].recommended.requests.memory).toBeGreaterThan(512 * 2 ** 20);
    const pr = changes.find((c) => c.name === 'payments');
    expect(pr).toMatchObject({ method: 'pull_request', status: 'proposed' });
    expect(pr!.pullRequest.provider).toBe('draft');
    const file = pr!.pullRequest.files.find((f: Json) => f.path === 'k8s/shop/payments.yaml');
    expect(file.after).toMatch(/memory: \d+Mi # sized before the card vault moved in-process/);
    expect(file.after).not.toContain('memory: 512Mi #');
  });

  it('shows search resized three days ago and verified', () => {
    const search = by('search');
    expect(search.status).toBe('applied');
    const change = changes.find((c) => c.name === 'search' && c.method === 'kubectl');
    expect(change).toBeDefined();
    expect(change!.status).toBe('applied');
    expect(change!.verification.status).toBe('ok');
    expect(change!.containers[0].before.requests.memory).toBe(8 * GiB);
    expect(Date.now() - Date.parse(change!.appliedAt)).toBeGreaterThan(2.9 * 86_400_000);
  });

  it('watches the agent change of two hours ago', () => {
    const agent = changes.find((c) => c.name === 'opsvorn-k8s-node');
    expect(agent).toMatchObject({ method: 'helm', status: 'applied' });
    expect(agent!.verification.status).toBe('watching');
    expect(by('opsvorn-k8s-node').status).toBe('applied');
  });

  it('finds the idle worker, the over-replicated storefront and the excluded data stores', () => {
    const idle = by('batch-ledger-export');
    expect(idle.action).toBe('idle');
    expect(idle.idle.days).toBeGreaterThanOrEqual(9);
    const web = by('web-frontend');
    expect(web.replicas).toMatchObject({ current: 12, recommended: 7 });
    for (const name of ['kafka', 'redis-sessions']) {
      expect(by(name).action).toBe('excluded');
      expect(by(name).policyName).toBe('Stateful data stores: hands off');
    }
    expect(by('search-reindex').policyName).toBe('Search batch jobs: cost mode');
  });

  it('records what the shop dry run would apply, without applying it', () => {
    const dry = changes.filter((c) => c.method === 'auto');
    expect(dry.length).toBeGreaterThan(0);
    for (const c of dry) {
      expect(c.status).toBe('proposed');
      expect(c.namespace).toBe('shop');
      expect(by(c.name).status).toBe('open');
    }
  });

  it('surfaces the savings among cloud cost recommendations', async () => {
    const ov = await h.api<Json>('GET', '/optimization/overview');
    const recs = (await h.api<{ recommendations: Json[] }>('GET', '/cost/recommendations')).recommendations.filter((r) => r.kind === 'rightsizing');
    const get = (id: string) => recs.find((r) => r.id === id);
    expect(get('rightsizing:workloads')).toMatchObject({ savings: ov.potentialSavings, href: '/optimization/workloads' });
    expect(get('rightsizing:workloads')!.title).toBe(`Rightsize ${ov.overProvisioned + ov.idle} over-provisioned Kubernetes workloads`);
    expect(get('rightsizing:nodes')).toMatchObject({ savings: ov.nodeSavings, href: '/optimization/nodes' });
    expect(get('rightsizing:nodes')!.title).toMatch(/^Remove \d+ Kubernetes nodes? from /);
    if (ov.underProvisioned) expect(get('rightsizing:risk')).toMatchObject({ savings: null, severity: 'high' });
  });
});
