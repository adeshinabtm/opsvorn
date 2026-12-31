import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sleep } from '../src/lib/util';
import type { MobileTestConfig } from '../src/shared/mobiletest';
import { containsMask, MASK, redactTestConfig, restoreMasked } from '../src/telemetry/synthetics/secrets';
import { seed as seedMobileDemo } from '../scripts/demo-mobiletest';
import { fakeAppium, type FakeAppium } from './fake-appium';
import { bootIntake, type Harness } from './intake-helpers';

let h: Harness;
let viewer: string;
let appium: FakeAppium;

beforeAll(async () => {
  h = await bootIntake();
  h.opsvorn.ctx.isLeader = () => true;
  viewer = (await h.addUser('Vic', 'viewer')).cookie;
});
afterAll(async () => h?.close());
beforeEach(async () => { appium = await fakeAppium({ username: 'cloud', password: 'cloud-secret' }); });
afterEach(async () => appium?.close());

const config = (more: Partial<MobileTestConfig> = {}): MobileTestConfig => ({
  platform: 'android',
  server: { url: appium.url, username: 'cloud', password: 'cloud-secret' },
  app: 'https://builds.example.com/shop.apk',
  devices: [{ name: 'Pixel 9', version: '16' }, { name: 'Pixel 8', version: '15' }],
  capabilities: { 'bstack:options': { accessKey: 'cloud-secret', buildName: 'shop' } },
  steps: [{ action: 'assert_visible', locator: { text: 'Welcome back' } }],
  screenshot: 'always',
  ...more,
});

async function create(name: string, c = config()) {
  return h.api<{ id: string; config: MobileTestConfig }>('POST', '/monitors', { type: 'mobile', name, intervalSeconds: 300, config: c });
}

async function finished(id: string) {
  for (let i = 0; i < 150; i++) {
    const run = await h.api('GET', `/synthetics/runs/${id}`);
    if (!['queued', 'running'].includes(run.status)) return run;
    await sleep(50);
  }
  throw new Error(`Run ${id} did not finish`);
}

describe('mobile synthetic API', () => {
  it('validates configs and masks cloud credentials for viewers, keeping them on edit', async () => {
    const invalid = await h.apiRaw('POST', '/monitors', { type: 'mobile', name: 'Invalid mobile', config: { platform: 'android', server: { url: appium.url }, steps: [{ action: 'tap' }] } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toMatch(/locator|app/);

    const m = await create('Mobile credentials');
    const masked = await h.api('GET', `/mobile-tests/${m.id}`, undefined, viewer);
    expect(masked.config.server).toEqual({ url: appium.url, username: 'cloud', password: MASK });
    expect(masked.config.capabilities['bstack:options']).toEqual({ accessKey: MASK, buildName: 'shop' });

    const updated = await h.api('PATCH', `/monitors/${m.id}`, { config: { ...config(), server: { url: appium.url, username: 'cloud', password: MASK }, capabilities: { 'bstack:options': { accessKey: MASK, buildName: 'new' } } } });
    expect(updated.config.server.password).toBe('cloud-secret');
    expect(updated.config.capabilities['bstack:options'].accessKey).toBe('cloud-secret');

    const list = await h.api<Array<{ id: string; type: string; mobileDevices: unknown[] }>>('GET', '/mobile-tests');
    expect(list.find((t) => t.id === m.id)).toMatchObject({ type: 'mobile', platform: 'android', mobileDevices: config().devices });
    const overview = await h.api('GET', '/synthetics/overview');
    expect(overview.tests.find((t: { id: string }) => t.id === m.id)).toMatchObject({ type: 'mobile', platform: 'android', mobileDevices: config().devices });
  });

  it('accepts embedded device-cloud credentials and masks signed build URLs', async () => {
    const url = new URL(appium.url);
    url.username = 'cloud';
    url.password = 'cloud-secret';
    const c = config({ server: { url: url.href }, app: 'https://builds.example.com/shop.apk?X-Amz-Signature=temporary' });
    const m = await create('Embedded credentials', c);
    const masked = await h.api('GET', `/mobile-tests/${m.id}`, undefined, viewer);
    expect(masked.config.server.url).toBe(url.href.replace('cloud-secret', MASK));
    expect(masked.config.app).toBe(MASK);
    expect(containsMask(masked.config)).toBe(true);
    const restored = restoreMasked(masked.config, c);
    expect(restored.server.url).toBe(url.href);
    expect(restored.app).toBe(c.app);
    expect(containsMask(restored)).toBe(false);
    expect(redactTestConfig({ app: 'https://builds.example.com/shop.apk' }, 'secrets').app).toBe('https://builds.example.com/shop.apk');
  });

  it('rejects keys unsupported by the selected platform and invalid counts', async () => {
    const invalid = await h.apiRaw('POST', '/monitors', { type: 'mobile', name: 'Invalid iOS key', config: config({ platform: 'ios', steps: [{ action: 'press_key', value: 'search' }] }) });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toMatch(/not available on iOS/);
    const count = await h.apiRaw('POST', '/monitors', { type: 'mobile', name: 'Invalid count', config: config({ steps: [{ action: 'assert_count', locator: { id: 'title' }, value: '1.5' }] }) });
    expect(count.statusCode).toBe(400);
    expect(count.json().error).toMatch(/whole number/);
  });

  it('runs one task per selected device, keeps PNG screenshots and exposes the mobile detail', async () => {
    const m = await create('Mobile checkout');
    const started = await h.api('POST', `/synthetics/tests/${m.id}/run`, { mobileDevices: [{ name: 'Pixel 9', version: '16' }] });
    expect(started.runs).toHaveLength(1);
    expect(started.runs[0]).toMatchObject({ testType: 'mobile', device: 'Pixel 9 (Android 16)' });

    const run = await finished(started.runs[0].id);
    expect(run).toMatchObject({ status: 'passed', testType: 'mobile', details: { mobile: { platform: 'android', device: 'Google Pixel 9' } } });
    expect(run.details.steps.map((s: { status: string }) => s.status)).toEqual(['passed', 'passed']);
    expect(run.artifact).toBeTruthy();
    expect(run.artifact).not.toBe('@result');
    expect(run.details.steps[0].screenshot).toBeTruthy();
    expect(run.details.steps.some((s: { screenshot?: string }) => s.screenshot === run.artifact)).toBe(true);
    expect(run.details.steps.every((s: { screenshot?: string }) => s.screenshot !== '@result')).toBe(true);
    const shot = await h.apiRaw('GET', `/artifacts/${run.artifact}`);
    expect(shot.statusCode).toBe(200);
    expect(shot.headers['content-type']).toBe('image/png');
    expect(shot.rawPayload.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(appium.requests[0]?.authorization).toBe(`Basic ${Buffer.from('cloud:cloud-secret').toString('base64')}`);
    expect(appium.sessions[0]?.caps['appium:deviceName']).toBe('Pixel 9');
    expect(appium.sessions[0]?.caps.ended).toBe(true);

    const results = await h.api('GET', `/mobile-tests/${m.id}/results`);
    expect(results.items.map((r: { id: string }) => r.id)).toContain(run.id);
  });

  it('keeps the final mobile screenshot when saving progress screenshots failed', async () => {
    const m = await create('Mobile screenshot fallback');
    const store = h.opsvorn.ctx.artifacts;
    const save = store.save.bind(store);
    let failed = 0;
    const spy = vi.spyOn(store, 'save').mockImplementation(async (b64, ext) => {
      if (failed++ < 2) throw new Error('temporary screenshot failure');
      return save(b64, ext);
    });
    try {
      const started = await h.api('POST', `/synthetics/tests/${m.id}/run`, { mobileDevices: [{ name: 'Pixel 9', version: '16' }] });
      const run = await finished(started.runs[0].id);
      expect(run.status).toBe('passed');
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(run.artifact).toBeTruthy();
      expect(run.artifact).not.toBe('@result');
      expect(run.details.steps.some((s: { screenshot?: string }) => s.screenshot === run.artifact)).toBe(true);
      expect((await h.apiRaw('GET', `/artifacts/${run.artifact}`)).statusCode).toBe(200);
    } finally {
      spy.mockRestore();
    }
  });

  it('honors a single device from the UI and retry, and preserves version when device names repeat', async () => {
    const m = await create('Mobile device selection', config({ devices: [
      { name: 'Pixel 9', version: '16', udid: 'pixel-16' },
      { name: 'Pixel 9', version: '15', udid: 'pixel-15' },
    ] }));
    const unknown = await h.apiRaw('POST', `/synthetics/tests/${m.id}/run`, { device: 'Missing phone' });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toMatch(/Unknown mobile device Missing phone/);

    const selected = await h.api('POST', `/synthetics/tests/${m.id}/run`, { device: 'Pixel 9 (Android 15)' });
    expect(selected.runs).toHaveLength(1);
    expect(selected.runs[0].device).toBe('Pixel 9 (Android 15)');
    const run = await finished(selected.runs[0].id);
    expect(run.status).toBe('passed');
    expect(appium.sessions[0]?.caps['appium:platformVersion']).toBe('15');
    expect(appium.sessions[0]?.caps['appium:udid']).toBe('pixel-15');

    const byUdid = await h.api('POST', `/mobile-tests/${m.id}/run`, { device: 'pixel-16' });
    expect(byUdid.runs).toHaveLength(1);
    expect(byUdid.runs[0].device).toBe('Pixel 9 (Android 16)');
    expect((await finished(byUdid.runs[0].id)).status).toBe('passed');
    expect(appium.sessions[1]?.caps['appium:udid']).toBe('pixel-16');

    const byVersion = await h.api('POST', `/synthetics/tests/${m.id}/run`, { mobileDevices: [{ name: 'Pixel 9', version: '15' }] });
    expect(byVersion.runs).toHaveLength(1);
    expect(byVersion.runs[0].device).toBe('Pixel 9 (Android 15)');
    expect((await finished(byVersion.runs[0].id)).status).toBe('passed');
    expect(appium.sessions[2]?.caps['appium:platformVersion']).toBe('15');
    expect(appium.sessions[2]?.caps['appium:udid']).toBe('pixel-15');
    expect(appium.sessions).toHaveLength(3);
  });

  it('previews one mobile device and rejects an unknown one', async () => {
    const bad = await h.apiRaw('POST', '/synthetics/preview', { type: 'mobile', config: config(), device: 'Unknown phone' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Unknown mobile device/);

    const preview = await h.api('POST', '/synthetics/preview', { type: 'mobile', config: config() });
    expect(preview).toMatchObject({ testType: 'mobile', device: 'Pixel 9 (Android 16)', trigger: 'preview' });
    const run = await finished(preview.id);
    expect(run.status).toBe('passed');
    expect(run.details.mobile.platform).toBe('android');
  });

  it('seeds working Android and iOS demo journeys without an external device cloud', async () => {
    const service = await h.api<{ id: string }>('POST', '/services', { name: 'Mobile demo checkout' });
    const person = { id: 'demo', name: 'Ada Lovelace' };
    const pillar = await seedMobileDemo({
      ctx: h.opsvorn.ctx,
      api: <T = Record<string, unknown>>(method: string, url: string, body?: unknown) => h.api<T>(method, url, body),
      baseUrl: 'http://opsvorn.test',
      shopUrl: 'http://shop.test',
      cachePort: 6379,
      start: Date.now(),
      story: { people: { ada: person, grace: person, alan: person, katherine: person }, services: { checkout: service.id, payments: service.id, search: service.id }, statusPage: { id: 'demo', component: () => 'demo' }, opsChannelId: 'demo' },
      ingestKey: async () => h.key,
      log: () => undefined,
    });
    try {
      expect(pillar?.lines?.[0]).toMatch(/Android and iOS checkout journeys/);
      const tests = await h.api<Array<{ id: string; name: string; enabled: boolean }>>('GET', '/mobile-tests');
      const android = tests.find((t) => t.name === 'Shop checkout (Android)')!;
      const ios = tests.find((t) => t.name === 'Shop checkout (iOS)')!;
      expect(android.enabled).toBe(false);
      const androidResults = await h.api('GET', `/mobile-tests/${android.id}/results`);
      const iosResults = await h.api('GET', `/mobile-tests/${ios.id}/results`);
      expect(androidResults.items.map((r: { status: string }) => r.status)).toEqual(['passed', 'failed']);
      expect(iosResults.items.map((r: { status: string }) => r.status)).toEqual(['passed']);
      expect(androidResults.items[0].artifact).toBeTruthy();
    } finally {
      await pillar?.stop?.();
    }
  });
});
