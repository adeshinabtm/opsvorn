// The Session Replay demo (scripts/demo-replay.ts): the simulated visits to the Acme shop go through
// the real intakes without a refusal, land in their RUM sessions, carry the story's frustration
// signals into the list and the heatmaps, and replay to the page each visitor last saw.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ReplayDemo, seedReplayDemo } from '../scripts/demo-replay';
import { shopLayout } from '../scripts/replay-demo/visits';
import type { ReplayHeatmap, ReplayHeatmapView, ReplaySegmentData, ReplaySessionList, ReplaySessionSummary } from '../src/shared/replay';
import { ReplayRenderer, ReplayTimeline } from '../src/shared/replay-player';
import { replaySegments } from '../src/telemetry/replay/query';
import { asDocument, FakeDocument, FakeElement, type FakeNode } from './replay-dom';
import { bootRum, type RumHarness } from './rum-helpers';

const MAYA = 'Maya: rage clicks on Checkout during the payment outage';
const COUPON = 'Dead clicks on "Apply coupon"';
const CHECK = 'Browser check: checkout journey';

let h: RumHarness;
let demo: ReplayDemo;
const now = Date.now();

beforeAll(async () => {
  h = await bootRum();
  demo = await seedReplayDemo({ ctx: h.opsvorn.ctx, start: now, now, procedural: 6 });
}, 120_000);

afterAll(async () => {
  await demo?.stop();
  await h?.close();
});

const visit = (name: string) => demo.visits.find((v) => v.name === name)!;

async function listed(query = ''): Promise<ReplaySessionList> {
  return h.api<ReplaySessionList>('GET', `/replay/sessions?app=${demo.app.id}&limit=200${query}`);
}

async function summary(name: string): Promise<ReplaySessionSummary> {
  const list = await listed('&synthetics=include');
  const found = list.replays.find((r) => r.sessionId === visit(name).session);
  expect(found, name).toBeDefined();
  return found!;
}

/** What a visitor reads: the text of the page without scripts, styles and comments. */
function text(n: FakeNode): string {
  if (n instanceof FakeElement) return n.localName === 'script' || n.localName === 'style' ? '' : n.childNodes.map(text).join('');
  return n.nodeType === 3 ? n.textContent : n.childNodes.map(text).join('');
}

describe('session replay demo', () => {
  it('records every visit through the real intakes', () => {
    expect(shopLayout().misses).toBe(0);
    expect(demo.stats.problems).toEqual([]);
    expect(demo.stats.rejected).toBe(0);
    expect(demo.visits.map((v) => v.name)).toEqual(expect.arrayContaining([MAYA, COUPON, 'Slow search on a phone', 'Abandoned cart', CHECK, 'Sign in and buy on an iPhone']));
    expect(demo.stats.visits).toBe(demo.visits.length);
    expect(demo.stats.segments).toBe(demo.visits.reduce((n, v) => n + v.segments.length, 0));
    expect(demo.stats.events).toBeGreaterThan(demo.visits.length * 3);
    for (const v of demo.visits) expect(v.end, v.name).toBeLessThanOrEqual(now);
  });

  it('lists the story: rage clicks on Checkout, dead clicks on "Apply coupon", browser checks apart', async () => {
    const checks = demo.visits.filter((v) => v.synthetic).length;
    expect(checks).toBe(3);
    expect((await listed()).total).toBe(demo.visits.length - checks);
    expect((await listed('&synthetics=only')).total).toBe(checks);

    const maya = await summary(MAYA);
    expect(maya.user.name).toBe('Maya Patel');
    expect(maya.rageClickCount).toBeGreaterThan(0);
    expect(maya.errorCount).toBeGreaterThan(0);
    expect(maya.consoleErrorCount).toBeGreaterThan(0);
    expect(maya.frustrationCount).toBeGreaterThan(0);

    const coupon = await summary(COUPON);
    expect(coupon.deadClickCount).toBeGreaterThan(1);
    expect(coupon.rageClickCount).toBe(0);
    expect(coupon.errorCount).toBeGreaterThan(0);
    expect(coupon.browser).toBe('Safari');

    const frustrated = await listed('&hasFrustration=true&sort=frustration');
    expect(frustrated.replays.map((r) => r.sessionId)).toEqual(expect.arrayContaining([visit(MAYA).session, visit(COUPON).session]));
  });

  it("draws the coupon's dead clicks on the cart's heatmap", async () => {
    const { views } = await h.api<{ views: ReplayHeatmapView[] }>('GET', `/replay/heatmaps?app=${demo.app.id}`);
    const cart = views.find((v) => v.route === '/cart');
    expect(cart?.deadClicks).toBeGreaterThan(0);
    const map = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${demo.app.id}&route=${encodeURIComponent('/cart')}`);
    expect(map.points.some((p) => p.kind === 'dead')).toBe(true);
    expect(map.targets.some((t) => t.dead > 0 && /coupon|apply/i.test(t.target))).toBe(true);
    expect(map.background).not.toBeNull();
  });

  it('replays every visit to the page the visitor last saw', async () => {
    expect(visit(MAYA).finalText).toContain('Payment failed. Please try again.');
    expect(visit(COUPON).finalText).toContain('Order placed!');
    for (const v of demo.visits) {
      expect(v.finalText, v.name).toMatch(/Acme/);
      const segments: ReplaySegmentData[] = [];
      for (let cursor: string | null = null; ; ) {
        const page = await replaySegments(h.opsvorn.ctx, demo.app.id, v.session, cursor);
        segments.push(...page.segments);
        cursor = page.next;
        if (!cursor) break;
      }
      expect(segments.length, v.name).toBe(v.segments.length);
      const timeline = new ReplayTimeline(segments);
      const d = new FakeDocument();
      const r = new ReplayRenderer(asDocument(d));
      r.setTimeline(timeline);
      r.seek(timeline.end);
      expect(r.problems, v.name).toBe(0);
      expect(text(d.body!), v.name).toBe(v.finalText);
    }
  }, 60_000);
});
