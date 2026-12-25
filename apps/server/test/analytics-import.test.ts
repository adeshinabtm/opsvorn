// History import: Amplitude and Mixpanel exports and Segment archives become the same events,
// people and merges as live data, can be imported twice without duplicates, and report the records
// they could not read by line.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countryOf } from '../src/telemetry/analytics/importer';
import type { AnalyticsEventRow, AnalyticsImportResult, PersonProfile } from '../src/telemetry/analytics/types';
import { bootAnalytics, DAY, dayStart, HOUR, MIN, type AnalyticsHarness } from './analytics-helpers';

let h: AnalyticsHarness;
const T = dayStart(3) + 10 * HOUR;

beforeAll(async () => {
  h = await bootAnalytics();
});

afterAll(async () => {
  await h?.close();
});

const ndjson = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n');
const iso = (ms: number) => new Date(ms).toISOString();
/** Amplitude's export time format: UTC without a zone, microseconds. */
const ampTime = (ms: number) => iso(ms).replace('T', ' ').replace('Z', '000');
const secs = (ms: number) => Math.floor(ms / 1000);

function upload(body: string | Buffer, query = '', cookie = h.cookie) {
  return h.opsvorn.app.inject({
    method: 'POST',
    url: `/api/v1/analytics/import${query}`,
    payload: body,
    headers: { 'content-type': 'application/x-ndjson', ...(cookie ? { cookie } : {}) },
  });
}

async function importOk(body: string | Buffer, query = ''): Promise<AnalyticsImportResult> {
  const res = await upload(body, query);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

const events = async (ref: string) => (await h.api<{ events: AnalyticsEventRow[] }>('GET', `/analytics/users/${encodeURIComponent(ref)}/events`)).events;
const profile = (ref: string) => h.api<PersonProfile>('GET', `/analytics/users/${encodeURIComponent(ref)}`);

describe('Amplitude exports', () => {
  it('imports events, page views, user properties, groups and the device-to-user merge', async () => {
    const web = {
      amplitude_id: 9001,
      platform: 'Web',
      os_name: 'Chrome',
      device_family: 'Mac OS X',
      device_type: 'Mac',
      country: 'United States',
      language: 'en-US',
      version_name: '2.4.0',
      library: 'amplitude-ts/2.5.0',
      device_id: 'amp-dev-1',
      session_id: T,
    };
    const res = await importOk(
      ndjson([
        {
          ...web,
          event_type: '[Amplitude] Page Viewed',
          user_id: null,
          event_time: ampTime(T),
          $insert_id: 'amp-1',
          event_properties: { '[Amplitude] Page Path': '/pricing', '[Amplitude] Page URL': 'https://shop.example.com/pricing', '[Amplitude] Page Title': 'Pricing' },
          user_properties: {},
        },
        { ...web, event_type: 'Signed Up', user_id: 'amp-alice', event_time: ampTime(T + MIN), $insert_id: 'amp-2', event_properties: { plan: 'pro' }, user_properties: { plan: 'pro', email: 'alice@amp.example' } },
        {
          ...web,
          event_type: 'Order Completed',
          user_id: 'amp-alice',
          event_time: ampTime(T + 2 * MIN),
          uuid: 'amp-3',
          event_properties: { revenue: 49 },
          user_properties: { plan: 'pro', email: 'alice@amp.example' },
          groups: { company: ['acme'] },
        },
        { event_type: '$groupidentify', user_id: 'amp-alice', event_time: ampTime(T + 3 * MIN), groups: { company: 'acme' }, group_properties: { name: 'Acme Inc', seats: 40 } },
      ]),
    );
    // User properties are sent when they change (once here), the group once per person.
    expect(res).toMatchObject({ format: 'amplitude', records: 4, events: 3, duplicates: 0, profiles: 3, skipped: 0, errors: [], from: T, to: T + 2 * MIN });

    const list = await events('amp-alice');
    expect(list.map((e) => e.name).sort()).toEqual(['$pageview', 'Order Completed', 'Signed Up']);
    const page = list.find((e) => e.name === '$pageview')!;
    expect(page).toMatchObject({
      page: '/pricing',
      url: 'https://shop.example.com/pricing',
      browser: 'Chrome',
      os: 'macOS',
      device: 'desktop',
      country: 'US',
      version: '2.4.0',
      sessionId: `amplitude:amp-dev-1:${T}`,
    });
    expect(Date.parse(page.ts)).toBe(T);
    expect(page.properties).toMatchObject({ title: 'Pricing' });
    expect(page.properties).not.toHaveProperty('[Amplitude] Page Path');

    const p = await profile('amp-dev-1');
    expect(p).toMatchObject({ userId: 'amp-alice', identified: true, email: 'alice@amp.example', plan: 'pro', groupId: 'acme' });
    expect(p.group).toMatchObject({ groupId: 'acme', name: 'Acme Inc', properties: { seats: 40 } });
    expect(p.identities).toEqual(expect.arrayContaining(['a:amp-dev-1', 'u:amp-alice']));
    expect(p.sessions.map((s) => s.sessionId)).toContain(`amplitude:amp-dev-1:${T}`);
  });
});

describe('Mixpanel exports', () => {
  it('imports events, $identify merges and people profiles', async () => {
    const res = await importOk(
      ndjson([
        {
          event: '$mp_web_page_view',
          properties: {
            time: secs(T),
            distinct_id: '$device:mp-dev-1',
            $device_id: 'mp-dev-1',
            $insert_id: 'mp-1',
            $browser: 'Firefox',
            $os: 'Windows',
            $current_url: 'https://shop.example.com/cart?coupon=1',
            current_url_path: '/cart',
            current_page_title: 'Cart',
            mp_country_code: 'DE',
            mp_lib: 'web',
            $lib_version: '2.55.0',
            utm_source: 'newsletter',
          },
        },
        { event: '$identify', properties: { time: secs(T + MIN), distinct_id: 'mp-bob', $anon_distinct_id: '$device:mp-dev-1', $identified_id: 'mp-bob' } },
        { event: 'Checkout Started', properties: { time: secs(T + 2 * MIN), distinct_id: 'mp-bob', $insert_id: 'mp-2', $os: 'iOS', $model: 'iPhone15,2', cart_value: 120 } },
        { $distinct_id: 'mp-bob', $properties: { $email: 'bob@mp.example', $name: 'Bob Builder', plan: 'team', $last_seen: iso(T + 5 * MIN).slice(0, 19) } },
      ]),
    );
    expect(res).toMatchObject({ format: 'mixpanel', records: 4, events: 2, profiles: 2, skipped: 0 });

    const list = await events('mp-dev-1');
    const page = list.find((e) => e.name === '$pageview')!;
    expect(page).toMatchObject({ page: '/cart', url: 'https://shop.example.com/cart?coupon=1', browser: 'Firefox', os: 'Windows', device: 'desktop', country: 'DE' });
    expect(page.properties).toMatchObject({ title: 'Cart', utm_source: 'newsletter' });
    for (const key of ['time', 'distinct_id', '$insert_id', '$browser', 'mp_lib', 'current_url_path']) expect(page.properties).not.toHaveProperty(key);
    const checkout = list.find((e) => e.name === 'Checkout Started')!;
    expect(checkout).toMatchObject({ userId: 'mp-bob', os: 'iOS', device: 'mobile', properties: { cart_value: 120 } });
    expect(Date.parse(checkout.ts)).toBe(secs(T + 2 * MIN) * 1000);

    expect(await profile('mp-dev-1')).toMatchObject({ userId: 'mp-bob', email: 'bob@mp.example', name: 'Bob Builder', plan: 'team' });
  });

  it('reads pretty-printed arrays and the Engage API response', async () => {
    const people = JSON.stringify({ page: 0, total: 1, results: [{ $distinct_id: 'mp-dana', $properties: { $email: 'dana@mp.example' } }] }, null, 2);
    expect(await importOk(people)).toMatchObject({ format: 'mixpanel', records: 1, profiles: 1 });
    expect(await profile('mp-dana')).toMatchObject({ email: 'dana@mp.example', eventCount: 0 });

    const array = JSON.stringify(
      [1, 2].map((i) => ({ event: 'Viewed Report', properties: { time: secs(T + i * MIN), distinct_id: 'mp-dana', report: `r${i}` } })),
      null,
      2,
    );
    expect(await importOk(array)).toMatchObject({ records: 2, events: 2, errors: [] });
  });
});

describe('Segment archives', () => {
  it('keeps the archived timestamp and normalizes country names', async () => {
    const res = await importOk(
      ndjson([
        { type: 'identify', userId: 'seg-carol', traits: { name: 'Carol', plan: 'enterprise' }, timestamp: iso(T), messageId: 'seg-0' },
        {
          type: 'track',
          event: 'Report Exported',
          userId: 'seg-carol',
          messageId: 'seg-1',
          originalTimestamp: iso(T + HOUR - 500),
          timestamp: iso(T + HOUR),
          sentAt: iso(T + HOUR + 2000),
          receivedAt: iso(T + HOUR + 2500),
          writeKey: 'archived-key',
          context: { location: { country: 'United Kingdom' }, library: { name: 'analytics.js', version: '5.2.0' } },
          properties: { format: 'csv' },
        },
      ]),
    );
    expect(res).toMatchObject({ format: 'segment', records: 2, events: 1, profiles: 1 });
    const [ev] = await events('seg-carol');
    expect(ev).toMatchObject({ name: 'Report Exported', country: 'GB', properties: { format: 'csv' } });
    expect(Date.parse(ev!.ts)).toBe(T + HOUR);
    expect(await profile('seg-carol')).toMatchObject({ name: 'Carol', plan: 'enterprise' });
  });

  it('maps retired country codes, and the names they share, to the current codes', () => {
    const codes = ['United Kingdom', 'UK', 'France', 'Russia', 'su', 'Germany ', 'Atlantis'].map(countryOf);
    expect(codes).toEqual(['GB', 'GB', 'FR', 'RU', 'RU', 'DE', null]);
  });
});

describe('re-imports and bad records', () => {
  it('accepts gzip and stores nothing twice, with or without insert ids', async () => {
    const records = [
      { event: 'Invoice Paid', properties: { time: secs(T), distinct_id: 'mp-erin', $insert_id: 'inv-1', amount: 10 } },
      { event: 'Invoice Paid', properties: { time: secs(T + MIN), distinct_id: 'mp-erin', amount: 20 } },
    ];
    const body = gzipSync(ndjson(records));
    expect(await importOk(body)).toMatchObject({ events: 2, duplicates: 0 });
    expect(await importOk(body)).toMatchObject({ events: 0, duplicates: 2 });
    expect(await importOk(ndjson(records), '?format=mixpanel')).toMatchObject({ format: 'mixpanel', events: 0, duplicates: 2 });
    expect(await events('mp-erin')).toHaveLength(2);
  });

  it('reports unreadable records by line and imports the rest', async () => {
    const body = [
      JSON.stringify({ event: 'Ok', properties: { time: secs(T), distinct_id: 'mp-frank', $insert_id: 'ok-1' } }),
      'not json',
      JSON.stringify({ hello: 'world' }),
      '',
      JSON.stringify({ event: 'No time', properties: { distinct_id: 'mp-frank' } }),
      JSON.stringify({ event: 'Ancient', properties: { time: secs(Date.now() - 500 * DAY), distinct_id: 'mp-frank' } }),
    ].join('\n');
    const res = await importOk(body);
    expect(res).toMatchObject({ records: 5, events: 1, skipped: 3, tooOld: 1 });
    expect(res.errors).toEqual([
      { line: 2, error: 'invalid JSON' },
      { line: 3, error: 'not an Amplitude, Mixpanel or Segment record' },
      { line: 5, error: 'missing or invalid "properties.time"' },
    ]);
  });

  it('reads the other lines when the first one is cut off', async () => {
    const body = ['{"event": "Cut off", "properties": {', JSON.stringify({ event: 'Kept', properties: { time: secs(T), distinct_id: 'mp-hal' } })].join('\n');
    expect(await importOk(body)).toMatchObject({ records: 2, events: 1, skipped: 1, errors: [{ line: 1, error: 'invalid JSON' }] });
  });

  it('needs a responder, a known format and an existing source', async () => {
    const line = ndjson([{ event: 'X', properties: { time: secs(T), distinct_id: 'x' } }]);
    expect((await upload(line, '', '')).statusCode).toBe(401);
    const viewer = await h.addUser('Vera', 'viewer');
    expect((await upload(line, '', viewer.cookie)).statusCode).toBe(403);
    expect((await upload(line, '?format=heap')).statusCode).toBe(400);
    expect((await upload(line, '?sourceId=00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);

    const source = await h.createSource({ name: 'Legacy Mixpanel' });
    const res = await importOk(ndjson([{ event: 'Sourced', properties: { time: secs(T), distinct_id: 'mp-gina', $insert_id: 's-1' } }]), `?sourceId=${source.id}`);
    expect(res.events).toBe(1);
    expect((await events('mp-gina'))[0]).toMatchObject({ name: 'Sourced', source: 'Legacy Mixpanel' });
  });
});
