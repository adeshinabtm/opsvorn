import { syntheticRuns } from '../src/db/schema';
import { runMobileTest } from '../src/checks/mobile';
import type { MobileStep, MobileTestConfig } from '../src/shared/mobiletest';
import { mobileDeviceLabel } from '../src/shared/mobiletest';
import { fakeAppium } from '../test/fake-appium';
import type { DemoSeed } from './demo-kit';

const HOUR = 3_600_000;
const steps = (): MobileStep[] => [
  { action: 'type', locator: { accessibilityId: 'Email address' }, value: 'rita@northwind.test' },
  { action: 'type', locator: { id: 'password' }, value: 'correct-horse' },
  { action: 'tap', locator: { text: 'Sign in' } },
  { action: 'assert_text', locator: { id: 'greeting' }, operator: 'equals', value: 'Hello rita' },
  { action: 'tap', locator: { text: 'Espresso cup' } },
  { action: 'tap', locator: { accessibilityId: 'Cart' } },
];

/** Real mobile test runs against a local Appium stand-in; no device cloud or external build is contacted. */
export const seed: DemoSeed = async (kit) => {
  const cloud = await fakeAppium({ base: '/wd/hub' });
  try {
    for (const [platform, name, version] of [['android', 'Pixel 9', '16'], ['ios', 'iPhone 17', '26.1']] as const) {
      const config: MobileTestConfig = {
        platform,
        server: { url: cloud.url },
        app: platform === 'android' ? 'https://builds.example.com/shop.apk' : 'https://builds.example.com/shop.ipa',
        devices: [{ name, version }],
        steps: steps(),
        screenshot: 'always',
      };
      const m = await kit.api<{ id: string; name: string }>('POST', '/monitors', {
        type: 'mobile',
        name: platform === 'android' ? 'Shop checkout (Android)' : 'Shop checkout (iOS)',
        description: 'A shopper signs in and adds a product to the cart. The demo uses a local Appium stand-in, not a paid device cloud.',
        intervalSeconds: 900,
        timeoutMs: 60_000,
        locations: ['local'],
        enabled: false,
        serviceId: kit.story.services.checkout,
        tags: ['mobile', 'checkout'],
        config,
      });
      const at = kit.start - (platform === 'android' ? 2 : 3) * HOUR;
      const save = async (c: MobileTestConfig, when: number) => {
        const result = await runMobileTest(c, { timeoutMs: 20_000, collectScreenshots: true });
        const details = result.outcome.details;
        for (const [key, b64] of result.screenshots) {
          const index = Number(key.split('/')[1]);
          const step = details.steps?.[index];
          if (step) step.screenshot = await kit.ctx.artifacts.save(b64, 'png');
        }
        const artifact = result.outcome.artifactBase64 ? await kit.ctx.artifacts.save(result.outcome.artifactBase64, 'png') : null;
        const durationMs = result.outcome.latencyMs;
        await kit.ctx.db.insert(syntheticRuns).values({
          testId: m.id,
          testName: m.name,
          testType: 'mobile',
          locationId: 'local',
          device: mobileDeviceLabel({ name, version }, platform),
          trigger: 'manual',
          status: result.outcome.status === 'up' ? 'passed' : 'failed',
          blocking: true,
          durationMs,
          message: result.outcome.message,
          details,
          artifact,
          logs: (details.steps ?? []).map((s, i) => ({ at: when + i * 100, level: s.status === 'failed' ? 'warn' : 'info', message: `${s.name}${s.error ? `: ${s.error}` : ''}` })),
          createdBy: kit.story.people.ada.name ?? 'Ada Lovelace',
          createdAt: new Date(when),
          startedAt: new Date(when),
          finishedAt: new Date(when + durationMs),
        });
      };
      await save(config, at);
      if (platform === 'android') await save({ ...config, steps: [...steps().slice(0, 4), { action: 'assert_text', locator: { id: 'greeting' }, operator: 'equals', value: 'Hello Bob', timeoutMs: 500 }] }, at - HOUR);
    }
    return { lines: ['Mobile tests:  Android and iOS checkout journeys, with a local Appium stand-in (/mobile-tests)'], stop: () => cloud.close() };
  } catch (err) {
    await cloud.close();
    throw err;
  }
};
