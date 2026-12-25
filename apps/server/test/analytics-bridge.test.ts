// The RUM bridge: RUM views and custom actions become product analytics events, sessions carry
// their performance facts, and synthetic or excluded traffic stays out.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RumApp } from '../src/shared/rum';
import { runRumBridge } from '../src/telemetry/analytics/bridge';
import type { AnalyticsEventRow, AnalyticsSettings, PersonProfile } from '../src/telemetry/analytics/types';
import { batch, bootRum, newSessionId, page, UA, type Json, type RumHarness } from './rum-helpers';

let h: RumHarness;
let store: RumApp;
let admin: RumApp;
const NOW = Date.now();
const ago = (min: number) => NOW - min * 60_000;
const S = { ada: newSessionId(), anon: newSessionId(), bot: newSessionId(), staff: newSessionId() };

const profile = (ref: string) => h.api<PersonProfile>('GET', `/analytics/users/${encodeURIComponent(ref)}`);
const eventNames = async (ref: string) =>
  (await h.api<{ events: AnalyticsEventRow[] }>('GET', `/analytics/users/${encodeURIComponent(ref)}/events`)).events.map((e) => e.name).sort();

async function ingest(app: RumApp, events: Json[], extra: Json, userAgent: string, country: string) {
  const res = await h.ingest(app, batch(events, extra), { now: NOW, userAgent, country });
  if (res.accepted !== events.length) throw new Error(`fixture not stored: ${JSON.stringify(res)}`);
}

beforeAll(async () => {
  h = await bootRum();
  store = await h.createApp({ name: 'Storefront', service: 'storefront-web' });
  admin = await h.createApp({ name: 'Admin console', service: 'admin-web' });
  await h.api('PUT', '/analytics/settings', { bridge: { excludeApps: [admin.id] } });

  const home = page(S.ada, 'https://store.test/');
  const checkout = page(S.ada, 'https://store.test/checkout', { name: 'Checkout' });
  await ingest(
    store,
    [
      home.view(ago(10), { lcp: 1200 }),
      home.action(ago(9.8), { type: 'custom', name: 'add_to_cart' }, { sku: 'A1', price: 30 }),
      home.action(ago(9.7), { name: 'Buy now', target: 'button#buy' }),
      checkout.view(ago(9), { lcp: 4200, inp: 350 }),
      checkout.resource(ago(8.9), { url: 'https://api.store.test/api/pay', method: 'POST', duration: 2500, status: 504 }),
      checkout.resource(ago(8.8), { url: 'https://api.store.test/api/cart', duration: 120, status: 200 }),
      checkout.error(ago(8.7), { message: 'Payment timed out', type: 'TimeoutError' }),
    ],
    { user: { id: 'u-ada', name: 'Ada', email: 'ada@example.com' } },
    UA.chromeMac,
    'US',
  );
  await ingest(store, [page(S.anon, 'https://store.test/pricing').view(ago(7), { lcp: 900 })], {}, UA.safariIphone, 'DE');
  await ingest(store, [page(S.bot, 'https://store.test/').view(ago(6))], { synthetic: true }, UA.synthetics, 'US');
  await ingest(admin, [page(S.staff, 'https://admin.store.test/orders').view(ago(5))], { user: { id: 'u-staff' } }, UA.firefoxLinux, 'US');
});

afterAll(async () => {
  await h?.close();
});

describe('RUM bridge', () => {
  it('turns views and custom actions into analytics events of the RUM user', async () => {
    const res = await runRumBridge(h.opsvorn.ctx, NOW);
    // Ada: identify + 2 pageviews + 1 custom action; the anonymous visitor: 1 pageview.
    expect(res).toMatchObject({ messages: 5, stored: 4, sessions: 2 });
    expect(res.scanned).toBeGreaterThan(0);

    const ada = await profile('u-ada');
    expect(ada).toMatchObject({ userId: 'u-ada', name: 'Ada', email: 'ada@example.com', identified: true, browser: 'Chrome', country: 'US' });
    expect(ada.identities).toEqual([`a:rum:${S.ada}`, 'u:u-ada']);
    expect(await eventNames('u-ada')).toEqual(['$pageview', '$pageview', 'add_to_cart']);
    const events = (await h.api<{ events: AnalyticsEventRow[] }>('GET', '/analytics/users/u-ada/events')).events;
    expect(events.find((e) => e.name === 'add_to_cart')!.properties).toMatchObject({ sku: 'A1', price: 30 });
    expect(events.filter((e) => e.name === '$pageview').map((e) => e.properties.path).sort()).toEqual(['/', '/checkout']);
  });

  it('records the performance facts of the session', async () => {
    const [session] = (await profile('u-ada')).sessions;
    expect(session).toMatchObject({
      sessionId: S.ada,
      pageCount: 2,
      eventCount: 3,
      lcpMs: 4200,
      inpMs: 350,
      errorCount: 1,
      topError: 'Payment timed out',
      slowRequests: [{ name: 'POST /api/pay', ms: 2500 }],
      rum: { id: S.ada, appId: store.id },
    });
  });

  it('keeps anonymous visitors anonymous and skips synthetic and excluded traffic', async () => {
    const anon = await profile(`rum:${S.anon}`);
    expect(anon).toMatchObject({ identified: false, userId: null, country: 'DE' });
    expect(anon.sessions[0]).toMatchObject({ lcpMs: 900, pageCount: 1, slowRequests: [] });
    expect((await h.apiRaw('GET', `/analytics/users/rum:${S.bot}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', '/analytics/users/u-staff')).statusCode).toBe(404);
  });

  it('only reads new RUM events, and a reset replays without duplicates', async () => {
    expect(await runRumBridge(h.opsvorn.ctx, NOW)).toMatchObject({ scanned: 0, messages: 0 });

    await ingest(store, [page(S.ada, 'https://store.test/thanks').view(ago(4))], { user: { id: 'u-ada', email: 'ada@example.com' } }, UA.chromeMac, 'US');
    expect(await runRumBridge(h.opsvorn.ctx, NOW)).toMatchObject({ scanned: 1, stored: 1 });
    expect((await profile('u-ada')).sessions[0]!.pageCount).toBe(3);

    expect((await h.apiRaw('POST', '/analytics/settings/bridge/reset')).statusCode).toBe(200);
    const replay = await runRumBridge(h.opsvorn.ctx, NOW);
    expect(replay.messages).toBeGreaterThan(0);
    expect(replay.stored).toBe(0);
    expect(await eventNames('u-ada')).toEqual(['$pageview', '$pageview', '$pageview', 'add_to_cart']);
    expect((await profile('u-ada')).sessions[0]!.pageCount).toBe(3);
  });

  it('can be turned off', async () => {
    const settings = await h.api<AnalyticsSettings>('PUT', '/analytics/settings', { bridge: { enabled: false } });
    expect(settings.bridge).toEqual({ enabled: false, excludeApps: [admin.id] });
    await ingest(store, [page(S.anon, 'https://store.test/signup').view(ago(3))], {}, UA.safariIphone, 'DE');
    expect(await runRumBridge(h.opsvorn.ctx, NOW)).toEqual({ scanned: 0, messages: 0, stored: 0, sessions: 0 });
    await h.api('PUT', '/analytics/settings', { bridge: { enabled: true } });
    expect(await runRumBridge(h.opsvorn.ctx, NOW)).toMatchObject({ messages: 1, stored: 1 });
  });
});
