// RUM coverage: real-user routes and actions against the ones synthetic sessions (attributed to tests
// through the SDK's session context) exercise.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RumApp } from '../src/shared/rum';
import type { SyntheticCoverage } from '../src/shared/types';
import { UNATTRIBUTED } from '../src/telemetry/synthetics/coverage';
import { batch, bootRum, type Json, newSessionId, page, type RumHarness, UA } from './rum-helpers';

let h: RumHarness;
let shop: RumApp;
let checkout: Json;
const now = Date.now();
const ago = (minutes: number) => now - minutes * 60_000;
const DAY = 86_400_000;

const coverage = (query = '', cookie?: string) => h.api<SyntheticCoverage>('GET', `/synthetics/coverage${query}`, undefined, cookie);

async function real(events: (p: ReturnType<typeof page>[]) => Json[], urls: string[], meta: Json = {}) {
  const sid = newSessionId();
  await h.ingest(shop, batch(events(urls.map((u) => page(sid, `https://shop.test${u}`)))), { userAgent: UA.chromeMac, ...meta });
}

async function synthetic(testId: string | null, events: (p: ReturnType<typeof page>[]) => Json[], urls: string[]) {
  const sid = newSessionId();
  const context = testId ? { synthetics: { testId, resultId: 'run-1', location: 'local' } } : {};
  await h.ingest(shop, batch(events(urls.map((u) => page(sid, `https://shop.test${u}`))), { synthetic: true, context }), { userAgent: UA.synthetics });
}

beforeAll(async () => {
  h = await bootRum();
  shop = await h.createApp({ name: 'Shop', service: 'shop-web' });
  await h.createApp({ name: 'Docs', service: 'docs-web' });
  const test = (name: string) =>
    h.api('POST', '/monitors', { type: 'browser', name, intervalSeconds: 300, config: { steps: [{ action: 'goto', value: 'https://shop.test/' }] } });
  checkout = await test('Checkout journey');
  await test('Search results');

  // Real users: 6 views on 4 routes, 5 actions with 4 distinct names, and an error on the untested route.
  await real(
    ([home, product, cart]) => [
      home!.view(ago(60)),
      home!.action(ago(59), { name: 'Search' }),
      product!.view(ago(58)),
      product!.action(ago(57), { name: 'Add to cart', frustration: ['rage_click'], count: 4 }),
      cart!.view(ago(56)),
      cart!.action(ago(55), { name: 'Checkout' }),
    ],
    ['/', '/products/42', '/cart'],
  );
  await real(
    ([home, orders]) => [
      home!.view(ago(50)),
      orders!.view(ago(49)),
      orders!.error(ago(48), { message: 'Cannot read properties of undefined', type: 'TypeError' }),
      orders!.action(ago(47), { name: 'Download invoice' }),
    ],
    ['/', '/account/orders?page=2&token=secret#top'],
  );
  await real(([product]) => [product!.view(ago(40)), product!.action(ago(39), { name: 'Add to cart' })], ['/products/7']);
  // Older than a week: only the 30-day window sees it.
  await real(([legacy]) => [legacy!.view(now - 8 * DAY)], ['/legacy'], { now: now - 8 * DAY + 60_000 });

  // The checkout test covers three routes and two of the actions; its "Search" is on another route.
  await synthetic(
    checkout.id,
    ([home, product, cart]) => [
      home!.view(ago(30)),
      product!.view(ago(29)),
      product!.action(ago(28), { name: 'Add to cart' }),
      cart!.view(ago(27)),
      cart!.action(ago(26), { name: 'Checkout' }),
      cart!.action(ago(25), { name: 'Search' }),
    ],
    ['/', '/products/9', '/cart'],
  );
  // A scheduled run (no test id) and a forged id that is no test: both stay unattributed.
  await synthetic(null, ([home]) => [home!.view(ago(20))], ['/']);
  await synthetic('00000000-0000-4000-8000-000000000000', ([home]) => [home!.view(ago(10))], ['/']);
});

afterAll(async () => {
  await h?.close();
});

describe('RUM coverage', () => {
  it('measures real-user views and actions against the synthetic ones', async () => {
    const c = await coverage();
    expect(c.app?.name).toBe('Shop');
    expect(c.apps.map((a) => a.name)).toEqual(['Docs', 'Shop']);
    expect(c.window).toBe('7d');
    expect(c.summary).toEqual({
      views: 6,
      coveredViews: 5,
      routes: 4,
      coveredRoutes: 3,
      actions: 5,
      coveredActions: 3,
      actionNames: 4,
      coveredActionNames: 2,
      syntheticSessions: 3,
    });

    expect(c.routes.map((r) => [r.route, r.views, r.sessions, r.syntheticViews, r.errors])).toEqual([
      ['/', 2, 2, 3, 0],
      ['/products/?', 2, 2, 1, 0],
      ['/account/orders', 1, 1, 0, 1],
      ['/cart', 1, 1, 1, 0],
    ]);
    const home = c.routes[0]!;
    expect(home.share).toBeCloseTo(2 / 6);
    expect(home.tests.map((t) => t.name).sort()).toEqual(['Checkout journey', UNATTRIBUTED]);
    const orders = c.routes.find((r) => r.route === '/account/orders')!;
    expect(orders.tests).toEqual([]);
    expect(orders.lastTestedAt).toBeNull();
    // Query strings and fragments can carry tokens, so the suggested start URL drops them.
    expect(orders.url).toBe('https://shop.test/account/orders');

    const byName = Object.fromEntries(c.actions.map((a) => [`${a.route} ${a.name}`, a]));
    expect(c.actions[0]).toMatchObject({ route: '/products/?', name: 'Add to cart', count: 2, sessions: 2, frustrations: 1, covered: true });
    expect(c.actions[0]!.tests).toEqual([{ id: checkout.id, name: 'Checkout journey' }]);
    expect(byName['/cart Checkout']?.covered).toBe(true);
    // Clicking "Search" on the cart page does not cover the real users' "Search" on the home page.
    expect(byName['/ Search']).toMatchObject({ covered: false, tests: [] });
    expect(byName['/account/orders Download invoice']?.covered).toBe(false);

    expect(c.tests.map((t) => [t.id, t.name, t.type, t.views, t.actions, t.routes])).toEqual([
      [checkout.id, 'Checkout journey', 'browser', 3, 3, 3],
      [null, UNATTRIBUTED, null, 2, 0, 1],
    ]);
  });

  it('widens to 30 days and scopes to another application', async () => {
    const month = await coverage('?window=30d');
    expect(month.window).toBe('30d');
    expect(month.summary).toMatchObject({ views: 7, routes: 5, coveredRoutes: 3 });
    expect(month.routes.find((r) => r.route === '/legacy')?.tests).toEqual([]);

    const docs = month.apps.find((a) => a.name === 'Docs')!;
    const empty = await coverage(`?appId=${docs.id}&window=bogus`);
    expect(empty.app?.name).toBe('Docs');
    expect(empty.window).toBe('7d');
    expect(empty.summary.views).toBe(0);
    expect(empty.routes).toEqual([]);
    expect(empty.tests).toEqual([]);
  });

  it('is readable by viewers and rejects unknown applications', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    expect((await coverage(`?appId=${shop.id}`, viewer.cookie)).summary.views).toBe(6);
    expect((await h.apiRaw('GET', '/synthetics/coverage?appId=not-an-id')).statusCode).toBe(404);
    expect((await h.apiRaw('GET', '/synthetics/coverage?appId=00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });
});
