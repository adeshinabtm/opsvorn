// Identity resolution (anonymous → identified, shared devices, alias), person and group
// properties, the people directory and the event catalog.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyticsEventRow, EventDef, PersonProfile, PersonSummary, PropDef } from '../src/telemetry/analytics/types';
import { bootAnalytics, dayStart, HOUR, identify, MIN, pageview, track, type AnalyticsHarness } from './analytics-helpers';

let h: AnalyticsHarness;
const T = dayStart(5) + 9 * HOUR;

beforeAll(async () => {
  h = await bootAnalytics();
});

afterAll(async () => {
  await h?.close();
});

const profile = (ref: string) => h.api<PersonProfile>('GET', `/analytics/users/${encodeURIComponent(ref)}`);
const names = async (ref: string) =>
  (await h.api<{ events: AnalyticsEventRow[] }>('GET', `/analytics/users/${encodeURIComponent(ref)}/events`)).events.map((e) => e.name).sort();

describe('identity', () => {
  it('joins anonymous history to the user on identify, across devices', async () => {
    await h.load([pageview({ anonymousId: 'laptop-1' }, '/', T), track({ anonymousId: 'laptop-1' }, 'product_viewed', T + MIN)]);
    await h.load([identify({ userId: 'alice', anonymousId: 'laptop-1' }, { email: 'alice@example.com', plan: 'free' }, T + 2 * MIN), track('alice', 'order_completed', T + 3 * MIN)]);
    // A second device: any call carrying both ids links it.
    await h.load([pageview({ anonymousId: 'phone-1' }, '/pricing', T + HOUR)]);
    await h.load([track({ userId: 'alice', anonymousId: 'phone-1' }, 'signup', T + HOUR + MIN)]);

    const p = await profile('alice');
    expect(p.identities.sort()).toEqual(['a:laptop-1', 'a:phone-1', 'u:alice']);
    expect(p).toMatchObject({ userId: 'alice', email: 'alice@example.com', identified: true, eventCount: 5 });
    expect(await names('alice')).toEqual(['$pageview', '$pageview', 'order_completed', 'product_viewed', 'signup']);
    expect((await profile('phone-1')).personId).toBe(p.personId);
    expect(new Date(p.firstSeen).getTime()).toBe(T);
    expect(new Date(p.lastSeen).getTime()).toBe(T + HOUR + MIN);
  });

  it('keeps two people apart on a shared device', async () => {
    await h.load([identify({ userId: 'bob', anonymousId: 'kiosk' }, { name: 'Bob' }, T), track({ anonymousId: 'kiosk' }, 'search', T + MIN)]);
    await h.load([track({ userId: 'carol', anonymousId: 'kiosk' }, 'login', T + 2 * MIN)]);
    const bob = await profile('bob');
    const carol = await profile('carol');
    expect(carol.personId).not.toBe(bob.personId);
    expect(await names('bob')).toEqual(['search']);
    expect(await names('carol')).toEqual(['login']);
  });

  it('merges two known ids with alias', async () => {
    await h.load([track('legacy-42', 'old_event', T), track('dave', 'new_event', T + MIN)]);
    await h.load([{ type: 'alias', previousId: 'legacy-42', userId: 'dave', timestamp: new Date(T + 2 * MIN).toISOString() }]);
    expect(await names('dave')).toEqual(['new_event', 'old_event']);
    expect((await profile('legacy-42')).personId).toBe((await profile('dave')).personId);
  });

  it('keeps the latest value of each trait whatever the arrival order, and the first $initial_* value', async () => {
    await h.load([identify('erin', { plan: 'pro', $initial_referrer: 'google.com', company: 'Globex' }, T + 2 * HOUR)]);
    // Arrives later but happened earlier.
    await h.load([identify('erin', { plan: 'free', $initial_referrer: 'twitter.com', seats: 3 }, T + HOUR)]);
    const p = await profile('erin');
    expect(p.plan).toBe('pro');
    expect(p.properties).toMatchObject({ plan: 'pro', $initial_referrer: 'twitter.com', company: 'Globex', seats: 3 });
    expect(new Date(p.firstSeen).getTime()).toBe(T + HOUR);
  });

  it('tracks groups and their traits', async () => {
    await h.load([{ type: 'group', userId: 'erin', groupId: 'globex', traits: { name: 'Globex', industry: 'energy' }, timestamp: new Date(T).toISOString() }]);
    expect((await profile('erin')).group).toMatchObject({ groupId: 'globex', name: 'Globex', properties: { industry: 'energy' } });
    const { groups } = await h.api<{ groups: Array<{ groupId: string; name: string | null; members: number }> }>('GET', '/analytics/groups?q=glob');
    expect(groups).toEqual([expect.objectContaining({ groupId: 'globex', name: 'Globex', members: 1 })]);
  });
});

describe('people directory', () => {
  it('searches people by id, email and name', async () => {
    const byEmail = await h.api<{ total: number; users: PersonSummary[] }>('GET', '/analytics/users?q=alice%40example');
    expect(byEmail.users.map((u) => u.userId)).toEqual(['alice']);
    const identified = await h.api<{ total: number; users: PersonSummary[] }>('GET', '/analytics/users?identified=true&limit=100');
    expect(identified.users.map((u) => u.userId).sort()).toEqual(['alice', 'bob', 'carol', 'dave', 'erin']);
    expect((await h.apiRaw('GET', '/analytics/users/nobody-here')).statusCode).toBe(404);
  });

  it('shows a profile timeline with sessions and top events', async () => {
    await h.load([
      track('frank', 'search', T, {}, { context: { sessionId: 's-1' } }),
      track('frank', 'search', T + MIN, {}, { context: { sessionId: 's-1' } }),
      pageview('frank', '/cart', T + 2 * MIN, { context: { sessionId: 's-1' } }),
    ]);
    const p = await profile('frank');
    expect(p.topEvents[0]).toEqual({ name: 'search', count: 2 });
    expect(p.sessions).toEqual([expect.objectContaining({ sessionId: 's-1', eventCount: 3, pageCount: 1 })]);
  });
});

describe('event catalog', () => {
  it('discovers events and property types, and keeps edits', async () => {
    await h.load([track('gina', 'checkout_started', T, { cart_value: 59.5, coupon: 'SPRING', express: true })]);
    const { events } = await h.api<{ events: EventDef[] }>('GET', '/analytics/defs/events?q=checkout');
    expect(events.map((e) => e.name)).toEqual(['checkout_started']);
    const { properties } = await h.api<{ properties: PropDef[] }>('GET', '/analytics/defs/properties?scope=event&event=checkout_started');
    const types = Object.fromEntries(properties.map((p) => [p.key, p.type]));
    expect(types).toMatchObject({ cart_value: 'number', coupon: 'string', express: 'boolean' });
    expect(properties.find((p) => p.key === 'coupon')!.samples).toContain('SPRING');

    const edited = await h.api<EventDef>('PATCH', '/analytics/defs/events', { name: 'checkout_started', description: 'Checkout page opened', verified: true });
    expect(edited).toMatchObject({ description: 'Checkout page opened', verified: true });
    await h.api('PATCH', '/analytics/defs/events', { name: 'checkout_started', hidden: true });
    expect((await h.api<{ events: EventDef[] }>('GET', '/analytics/defs/events?q=checkout')).events).toEqual([]);
    expect((await h.api<{ events: EventDef[] }>('GET', '/analytics/defs/events?q=checkout&hidden=true')).events).toHaveLength(1);

    const { properties: userProps } = await h.api<{ properties: PropDef[] }>('GET', '/analytics/defs/properties?scope=user');
    expect(userProps.map((p) => p.key)).toEqual(expect.arrayContaining(['plan', 'email']));
    const { values } = await h.api<{ values: Array<{ value: string; count: number }> }>('GET', '/analytics/defs/values?scope=user&key=plan');
    expect(values.map((v) => v.value).sort()).toEqual(['free', 'pro']);
  });
});
