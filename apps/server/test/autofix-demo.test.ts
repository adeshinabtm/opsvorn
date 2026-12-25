// The autofix demo seed (scripts/demo-autofix.ts) on a fresh instance: its sessions ran through the
// real pipeline and GitHub client against the fake GitHub it serves, and their links open its pages.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_SCM_TOKEN, seed } from '../scripts/demo-autofix';
import type { DemoPillar } from '../scripts/demo-kit';
import { seedRightsizing, type RightsizingSeedResult } from '../scripts/demo-rightsizing';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const DAY = 24 * 3_600_000;

let h: Harness;
let rightsizing: RightsizingSeedResult;
let pillar: DemoPillar | undefined;
let grace: { id: string; cookie: string };
const logs: string[] = [];

async function sessionFrom(source: string): Promise<Json> {
  const { sessions } = await h.api<{ sessions: Json[] }>('GET', `/autofix/sessions?source=${source}`);
  expect(sessions).toHaveLength(1);
  return h.api<Json>('GET', `/autofix/sessions/${sessions[0].id}`);
}

async function page(url: string): Promise<{ status: number; html: string }> {
  const res = await fetch(url);
  return { status: res.status, html: await res.text() };
}

beforeAll(async () => {
  h = await bootIntake();
  const me = await h.api<Json>('GET', '/auth/me');
  grace = await h.addUser('Grace', 'admin');
  const alan = await h.addUser('Alan', 'responder');
  const katherine = await h.addUser('Katherine', 'responder');
  rightsizing = await seedRightsizing({ ctx: h.opsvorn.ctx, userId: me.id, userName: me.name });
  pillar = await seed({
    ctx: h.opsvorn.ctx,
    api: h.api,
    baseUrl: 'http://opsvorn.test',
    shopUrl: 'http://127.0.0.1:9',
    cachePort: 0,
    start: Date.now(),
    story: {
      people: { ada: { id: me.id }, grace: { id: grace.id }, alan: { id: alan.id }, katherine: { id: katherine.id } },
      services: { checkout: '', payments: '', search: '' },
      statusPage: { id: '', component: () => '' },
      opsChannelId: '',
    },
    ingestKey: async () => '',
    log: (m) => logs.push(m),
  });
}, 120_000);

afterAll(async () => {
  await pillar?.stop?.();
  rightsizing?.restore();
  await h?.close();
});

describe('autofix demo seed', () => {
  it('fixed the checkout TypeError two days ago: approved by Grace, CI green, merged', async () => {
    expect(logs).toEqual([]);
    const s = await sessionFrom('apm_error');
    expect(s).toMatchObject({ status: 'merged', fixer: 'null_guard', repo: 'acme/checkout-api', ciState: 'passed', prNumber: 512 });
    expect(s.createdBy.name).toBe('Alan');
    expect(s.approvedBy.name).toBe('Grace');
    expect(Date.now() - Date.parse(s.createdAt)).toBeGreaterThan(2 * DAY);
    expect(Date.now() - Date.parse(s.validation.at)).toBeGreaterThan(2 * DAY);
    expect(s.evidence.logs[1]).toMatchObject({ level: 'error', message: expect.stringMatching(/^POST \/carts\/\w+\/quote 500/) });
    expect(Date.now() - Date.parse(s.evidence.logs[1].at)).toBeGreaterThan(2 * DAY);
    expect(s.evidence.frames[0]).toMatchObject({ fn: 'cartTotals', path: 'src/cart/totals.ts', line: 17, inApp: true });
    expect(s.evidence.commits.map((c: Json) => c.message.split('\n')[0])).toContain('Remove expired promotions from carts at quote time (#509)');
    expect(s.patch.diff).toContain('+  const discount = cart.promotion?.code ? Math.min(subtotal, cart.promotion.amount) : 0;');
    expect(s.ci.checks.map((c: Json) => c.name).sort()).toEqual(['build', 'lint', 'test']);
    const messages = s.steps.map((x: Json) => x.message).join('\n');
    expect(messages).toMatch(/Approved by Grace/);
    expect(messages).toMatch(/CI passed/);
    expect(messages).toMatch(/was merged/);
    // Every step is on the story's timeline, not when the seed ran.
    expect(s.steps.every((x: Json) => Date.now() - Date.parse(x.at) > DAY)).toBe(true);

    const pr = await page(s.pullRequest.url);
    expect(pr.status).toBe(200);
    expect(pr.html).toContain('Merged');
    expect(pr.html).toContain('cart.promotion?.code');
    const code = s.evidence.items.find((i: Json) => i.url?.includes('/blob/') && i.url.includes('src/cart/totals.ts'));
    expect(code.url).toMatch(/#L17$/);
    const blob = await page(code.url.replace(/#.*$/, ''));
    expect(blob.status).toBe(200);
    expect(blob.html).toContain('id="L17"');
  });

  it('leaves the checkout resize awaiting approval; approving opens acme/deploy#389 as a draft', async () => {
    const s = await sessionFrom('optimization');
    expect(s).toMatchObject({ status: 'awaiting_approval', fixer: 'k8s_resources', repo: 'acme/deploy' });
    expect(s.createdBy.name).toBe('Katherine');
    expect(s.patch.files.map((f: Json) => f.path)).toEqual(['k8s/shop/checkout.yaml']);

    const approved = await h.api<Json>('POST', `/autofix/sessions/${s.id}/approve?wait=1`, {}, grace.cookie);
    expect(approved).toMatchObject({ status: 'pr_open', prNumber: 389 });
    expect(approved.pullRequest).toMatchObject({ repo: 'acme/deploy', draft: true, state: 'open', base: 'main' });
    const pr = await page(approved.pullRequest.url);
    expect(pr.html).toContain('Draft');
    expect(pr.html).toContain('k8s/shop/checkout.yaml');
  });

  it('serves the repositories, and the API only with the demo token', async () => {
    const s = await sessionFrom('apm_error');
    const origin = new URL(s.pullRequest.url).origin;
    const repo = await page(`${origin}/acme/checkout-api`);
    expect(repo.html).toContain('Remove expired promotions from carts at quote time (#509)');
    expect((await fetch(`${origin}/api/user`)).status).toBe(401);
    const me = await fetch(`${origin}/api/user`, { headers: { authorization: `Bearer ${DEMO_SCM_TOKEN}` } });
    expect(((await me.json()) as Json).login).toBe('opsvorn-autofix[bot]');
    expect((await page(`${origin}/acme/nope`)).status).toBe(404);
  });
});
