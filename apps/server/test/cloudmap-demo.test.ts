// The cloud map demo seed against a real database: six days of history, the alarm, the rules and
// what they page, every view of the result, and seeding again.
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_STAGES, demoInventory, seedCloudmap, type CloudmapSeedResult } from '../scripts/demo-cloudmap';
import { alerts, cloudmapRules } from '../src/db/schema';
import type { CloudChange, MapLayout, MapResponse } from '../src/shared/cloudmap';
import { bootIntake, type Harness } from './intake-helpers';

let h: Harness;
let securityId: string;
let paymentsId: string;
let out: CloudmapSeedResult;
const logs: string[] = [];
const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const final = demoInventory();
const idOf = (name: string) => final.resources.find((r) => r.name === name)!.id;

beforeAll(async () => {
  h = await bootIntake();
  securityId = (await h.api<{ id: string }>('POST', '/services', { name: 'Security' })).id;
  paymentsId = (await h.api<{ id: string }>('POST', '/services', { name: 'Payments' })).id;
  out = await seedCloudmap({ ctx: h.opsvorn.ctx, now: NOW, securityServiceId: securityId, databaseServiceId: paymentsId, channelIds: [], log: (m) => logs.push(m) });
});
afterAll(async () => {
  await h?.close();
});

type Box = { x: number; y: number; w: number; h: number };
const inside = (a: Box, b: Box) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Nodes inside their groups, groups inside their parents, and (but for host cells) no two nodes on top of each other. */
function expectLegible(l: MapLayout, cells: boolean): void {
  const groups = new Map(l.groups.map((g) => [g.id, g]));
  for (const n of l.nodes) if (n.groupId) expect(inside(n, groups.get(n.groupId)!), `${n.id} inside ${n.groupId}`).toBe(true);
  for (const g of l.groups) if (g.parentId) expect(inside(g, groups.get(g.parentId)!), `${g.id} inside its parent`).toBe(true);
  if (cells) return;
  for (let i = 0; i < l.nodes.length; i++) {
    for (let j = i + 1; j < l.nodes.length; j++) expect(overlaps(l.nodes[i]!, l.nodes[j]!), `${l.nodes[i]!.id} / ${l.nodes[j]!.id}`).toBe(false);
  }
}

describe('the cloud map demo', () => {
  it('seeds quickly and without a failing step', () => {
    expect(logs).toEqual([]);
    expect(out).toMatchObject({ resources: final.resources.length, rules: 3 });
    expect(out.changes).toBeGreaterThan(20);
    // The brief asks for under 5 s; the bound leaves room for a loaded machine.
    expect(out.ms).toBeLessThan(15_000);
  });

  it('replays one collection per stage after the baseline', async () => {
    const res = await h.api<{ changes: CloudChange[]; next: string | null }>('GET', '/cloud-map/changes?limit=500');
    expect(res.next).toBeNull();
    expect(res.changes).toHaveLength(out.changes);
    const times = [...new Set(res.changes.map((c) => c.at))].sort();
    expect(times).toEqual(DEMO_STAGES.slice(1).map((s) => new Date(NOW - s.ago).toISOString()));
  });

  it('pages for the exposures of the last day and raises the database alarm', async () => {
    expect(out.fired).toBe(5);
    const list = await h.opsvorn.ctx.db.select({ serviceId: alerts.serviceId, dedupKey: alerts.dedupKey, summary: alerts.summary, source: alerts.source }).from(alerts);
    // Resource ids are ARNs: the key is cloudmap:<rule>:<resource>.
    const security = list.filter((a) => a.serviceId === securityId).map((a) => [a.dedupKey.split(':').slice(2).join(':'), a.summary]);
    expect(security.sort()).toEqual(
      [
        [idOf('bastion-ssh'), 'Public exposure turned on: Security group bastion-ssh'],
        [idOf('debug-box'), 'Public exposure turned on: EC2 instance debug-box'],
      ].sort(),
    );
    expect(list.filter((a) => a.serviceId === paymentsId)).toEqual([expect.objectContaining({ dedupKey: 'cloudwatch:payments-db:connections', source: 'cloudwatch' })]);
    const rules = await h.opsvorn.ctx.db.select({ name: cloudmapRules.name, violations: cloudmapRules.violations, firing: cloudmapRules.firing }).from(cloudmapRules);
    expect(rules.find((r) => r.name === 'Infrastructure changed outside Terraform or CI')).toMatchObject({ violations: 1 });
    expect(rules.find((r) => r.name === 'Resources without team and env tags')?.firing).toContain(idOf('debug-box'));
  });

  it('draws every view of the estate legibly', async () => {
    for (const view of ['blueprint', 'isometric', 'hostmap', 'service'] as const) {
      const m = await h.api<MapResponse>('GET', `/cloud-map/map?view=${view}&overlays=health,cost,security,changes`);
      // The service view needs APM services, which come from traces (none here).
      if (view !== 'service') expect(m.layout.nodes.length, view).toBeGreaterThan(10);
      expectLegible(m.layout, view === 'hostmap');
    }
    const focused = await h.api<MapResponse>('GET', `/cloud-map/map?view=service&focus=checkout`);
    expectLegible(focused.layout, false);
    const blueprint = await h.api<MapResponse>('GET', '/cloud-map/map?overlays=security');
    expect(blueprint.overlays.security?.[idOf('bastion-ssh')]?.severity).toBe('high');
  });

  it('only refreshes the inventory when seeded again', async () => {
    const again = await seedCloudmap({ ctx: h.opsvorn.ctx, now: NOW + 60_000, securityServiceId: securityId, databaseServiceId: paymentsId, log: (m) => logs.push(m) });
    expect(again).toMatchObject({ resources: final.resources.length, changes: 0, rules: 0, fired: 0 });
    expect(logs).toEqual([]);
    expect(await h.opsvorn.ctx.db.select({ id: cloudmapRules.id }).from(cloudmapRules)).toHaveLength(3);
    expect(await h.opsvorn.ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.source, 'cloudwatch'))).toHaveLength(1);
  });
});
