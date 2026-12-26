import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMobileTest, sessionCapabilities, type MobileRunOptions } from '../src/checks/mobile';
import { keepableScreenshot, screenTexts } from '../src/checks/mobile/screen';
import { serverAddress } from '../src/checks/mobile/webdriver';
import { createApiState } from '../src/checks/api';
import { decodePng } from '../src/checks/visual';
import type { MobileStep, MobileTestConfig } from '../src/shared/mobiletest';
import { fakeAppium, type FakeAppium } from './fake-appium';

let appium: FakeAppium;

beforeEach(async () => {
  appium = await fakeAppium();
});
afterEach(async () => {
  await appium.close();
});

const SIGN_IN: MobileStep[] = [
  { action: 'type', locator: { accessibilityId: 'Email address' }, value: 'rita@northwind.test' },
  { action: 'type', locator: { id: 'password' }, value: 'correct-horse' },
  { action: 'tap', locator: { text: 'Sign in' } },
];

const test = (steps: MobileStep[], more: Partial<MobileTestConfig> = {}): MobileTestConfig => ({
  platform: 'android',
  server: { url: appium.url },
  app: 'https://builds.example.com/shop.apk',
  devices: [],
  steps,
  ...more,
});

const run = (config: MobileTestConfig, opts: Partial<MobileRunOptions> = {}) => runMobileTest(config, { timeoutMs: 20_000, collectScreenshots: true, ...opts });

const failure = async (config: MobileTestConfig, opts?: Partial<MobileRunOptions>) => {
  const { outcome } = await run(config, opts);
  expect(outcome.status).toBe('down');
  return outcome;
};

describe('mobile app tests', () => {
  for (const platform of ['android', 'ios'] as const) {
    it(`signs in, scrolls to a product and buys it (${platform})`, async () => {
      const { outcome, screenshots } = await run(
        test(
          [
            ...SIGN_IN,
            { action: 'assert_text', locator: { id: 'greeting' }, operator: 'equals', value: 'Hello rita' },
            { action: 'scroll_to', locator: { text: 'gift card' } },
            { action: 'tap', locator: { text: 'Gift card', exact: true } },
            { action: 'tap', locator: { accessibilityId: 'Cart' } },
            { action: 'extract', locator: { id: 'total' }, variable: 'TOTAL' },
            { action: 'assert_screen_contains', value: '€12.00' },
            { action: 'tap', locator: { text: 'Pay' } },
            { action: 'alert', accept: true },
          ],
          { platform },
        ),
      );
      expect(outcome.message).toMatch(/^11 step\(s\) passed in \d+ms$/);
      expect(outcome.status).toBe('up');
      expect(outcome.details.steps!.map((s) => s.status)).toEqual(Array(12).fill('passed'));
      expect(outcome.details.steps![0]).toMatchObject({ kind: 'launch', name: 'Start the app on the device' });
      expect(outcome.details.variables).toEqual({ TOTAL: 'Total "today"\n€12.00' });
      expect(outcome.details.synthetics).toEqual({});
      expect(outcome.details.mobile).toEqual(
        platform === 'android'
          ? { platform, device: 'Google Pixel 9', version: '16', udid: 'emulator-5554', appId: 'com.example.shop', session: 's0' }
          : { platform, device: 'iPhone 17', version: '26.1', udid: 'SIM-1', appId: 'com.example.Shop', session: 's0' },
      );
      expect(screenshots.size).toBe(12);
      expect(appium.sessions[0]!.caps.ended).toBe(true);
    });
  }

  it('sends the capabilities of the test, with its variables', () => {
    const state = createApiState({ timeoutMs: 1000, testVariables: { BUILD: '4211' } });
    const config = test([], {
      app: 'https://builds.example.com/{{ BUILD }}/shop.apk',
      keepData: true,
      capabilities: { 'appium:newCommandTimeout': 60, 'bstack:options': { buildName: 'Build {{ BUILD }}', tags: ['{{ BUILD }}'] } },
    });
    expect(sessionCapabilities(config, { name: 'Pixel 9', version: '16' }, state)).toEqual({
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:deviceName': 'Pixel 9',
      'appium:platformVersion': '16',
      'appium:app': 'https://builds.example.com/4211/shop.apk',
      'appium:noReset': true,
      'appium:newCommandTimeout': 60,
      'bstack:options': { buildName: 'Build 4211', tags: ['4211'] },
    });
  });

  it('restarts an app that is already on the device', async () => {
    const { outcome } = await run(test([{ action: 'assert_visible', locator: { text: 'Welcome back' } }], { app: undefined, appId: 'com.example.shop' }));
    expect(outcome.message).toMatch(/^1 step\(s\) passed/);
    const scripts = appium.requests.filter((r) => r.path.endsWith('/execute/sync')).map((r) => [r.body.script, r.body.args[0]]);
    expect(scripts).toEqual([
      ['mobile: terminateApp', { appId: 'com.example.shop' }],
      ['mobile: activateApp', { appId: 'com.example.shop' }],
    ]);
  });

  it('runs HTTP steps with overrides and correlates their trace', async () => {
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
      const { outcome } = await run(test([{ action: 'http', request: { name: 'Health', url, headers: { 'x-test': '{{ HEADER }}' } } }], { variables: { HEADER: 'mobile' } }), { overrides: { headers: { 'x-extra': 'override' } } });
      expect(outcome.status).toBe('up');
      expect(outcome.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(outcome.details.trace?.steps).toHaveLength(1);
      expect(seen[0]).toMatchObject({ 'x-test': 'mobile', 'x-extra': 'override', traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/) });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('waits for slow screens and says which locator found the element', async () => {
    appium.behave.slowHomeMs = 900;
    const { outcome } = await run(
      test([
        ...SIGN_IN,
        { action: 'wait_for', locator: { accessibilityId: 'moved', id: 'greeting' } },
        { action: 'assert_absent', locator: { accessibilityId: 'Loading' } },
        { action: 'tap', locator: { id: 'product' } },
      ]),
    );
    expect(outcome.status).toBe('up');
    const [greeting, , product] = outcome.details.steps!.slice(4);
    expect(greeting!.durationMs).toBeGreaterThan(400);
    expect(greeting!.locator).toEqual({ strategy: 'id', value: 'greeting', fragile: true, reason: 'Found by its id only', tried: ['accessibilityId', 'id'] });
    expect(product!.locator!.reason).toMatch(/^\d elements match; the first one was used$/);
    expect(outcome.details.fragileSteps).toBe(2);
  });

  it('explains what went wrong, keeps the screenshot and skips the rest', async () => {
    const outcome = await failure(test([...SIGN_IN, { action: 'assert_text', locator: { id: 'greeting' }, value: 'Hello Bob', timeoutMs: 600 }, { action: 'back' }]));
    expect(outcome.message).toBe('Step "#greeting contains "Hello Bob"" failed: The text of #greeting is "Hello rita", expected it to contain "Hello Bob"');
    expect(outcome.details.steps!.map((s) => s.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'failed', 'skipped']);
    expect(outcome.artifactBase64).toMatch(/^iVBOR/);

    const reason = async (step: MobileStep) => (await failure(test([{ timeoutMs: 500, ...step }]))).details.steps![1]!.error;
    expect(await reason({ action: 'tap', locator: { text: 'Register' } })).toBe('No element matches "Register" after 500 ms');
    expect(await reason({ action: 'tap', locator: { id: 'help' } })).toBe('#help is there but not visible after 500 ms');
    expect(await reason({ action: 'assert_absent', locator: { id: 'title' } })).toBe('#title is still visible after 500 ms');
    expect(await reason({ action: 'assert_count', locator: { id: 'title' }, operator: 'gte', value: '2' })).toBe('1 visible element matches #title, expected at least 2');
    expect(await reason({ action: 'assert_attribute', locator: { id: 'sign_in' }, attribute: 'enabled', operator: 'equals', value: 'true' })).toBe('enabled of #sign_in is "false", expected it to be "true"');
    expect(await reason({ action: 'assert_screen_contains', value: 'Hello' })).toBe('The screen doesn\'t show "Hello" after 500 ms');
    expect(await reason({ action: 'alert' })).toBe('No system dialog came up within 500 ms');
    expect(await reason({ action: 'scroll_to', locator: { text: 'Imprint' }, timeoutMs: 5000 })).toBe('Scrolled to the end without finding "Imprint"');
    expect(await reason({ action: 'tap', locator: { xpath: '//*[@text="Bye"]' } })).toMatch(/^No element matches/);
  });

  it('notices that the app crashed', async () => {
    appium.behave.crashOnCheckout = true;
    const outcome = await failure(
      test([...SIGN_IN, { action: 'open_link', value: 'shop://app/cart' }, { action: 'tap', locator: { text: 'Pay now' } }, { action: 'alert', timeoutMs: 500 }]),
    );
    expect(outcome.message).toBe(`Step "Accept the system dialog" failed: No system dialog came up within 500 ms. The app isn't running any more: it crashed or was closed.`);
  });

  it('carries out keys, gestures and rotation', async () => {
    const { outcome } = await run(
      test([
        { action: 'tap', locator: { accessibilityId: 'Email address' } },
        { action: 'type', value: 'a@b.test' },
        { action: 'clear', locator: { id: 'email' } },
        { action: 'type', value: 'rita@northwind.test' },
        { action: 'press_key', value: 'enter' },
        { action: 'hide_keyboard' },
        { action: 'type', locator: { id: 'password' }, value: 'correct-horse' },
        { action: 'tap', locator: { id: 'sign_in' } },
        { action: 'double_tap', locator: { text: 'Milk jug' } },
        { action: 'long_press', locator: { text: 'Milk jug' } },
        { action: 'assert_text', locator: { accessibilityId: 'Cart' }, value: 'Cart (3)' },
        { action: 'swipe', value: '{{ DIRECTION }}' },
        { action: 'assert_absent', locator: { id: 'greeting' } },
        { action: 'swipe', value: 'down' },
        { action: 'wait_for', locator: { id: 'greeting' } },
        { action: 'rotate', value: '{{ ORIENTATION }}' },
        { action: 'background', value: '{{ SECONDS }}' },
        { action: 'wait', value: '{{ WAIT }}' },
        { action: 'restart_app' },
      ], { variables: { DIRECTION: 'up', ORIENTATION: 'landscape', SECONDS: '1', WAIT: '10' } }),
    );
    expect(outcome.message).toMatch(/^19 step\(s\) passed/);
    expect(appium.sessions[0]).toMatchObject({ orientation: 'LANDSCAPE', opened: ['key 66'], email: 'rita@northwind.test' });
  });

  it('runs on several devices and reports the one that failed', async () => {
    const config = test([{ action: 'assert_visible', locator: { text: 'Welcome back' } }], {
      devices: [{ name: 'Pixel 9', version: '16' }, { name: 'Galaxy S26', version: '16' }],
      screenshot: 'always',
    });
    const progress: Array<[number, number, number, string | undefined]> = [];
    const up = await run(config, { onStep: (e) => progress.push([e.deviceIndex, e.index, e.total, e.result.device]) });
    expect(up.outcome.message).toMatch(/^1 step\(s\) passed in \d+ms on 2 devices$/);
    expect(up.outcome.details.devices!.map((d) => [d.status, d.message])).toEqual([
      ['up', '1 step(s) passed'],
      ['up', '1 step(s) passed'],
    ]);
    expect(up.outcome.details.steps!.map((s) => s.device)).toEqual(['Pixel 9 (Android 16)', 'Pixel 9 (Android 16)', 'Galaxy S26 (Android 16)', 'Galaxy S26 (Android 16)']);
    expect(progress.sort((a, b) => a[1] - b[1])).toEqual([
      [0, 0, 4, 'Pixel 9 (Android 16)'], [0, 1, 4, 'Pixel 9 (Android 16)'], [1, 2, 4, 'Galaxy S26 (Android 16)'], [1, 3, 4, 'Galaxy S26 (Android 16)'],
    ]);
    expect(up.artifactKey).toBe('0/1');
    expect(appium.sessions.map((s) => s.caps['appium:deviceName']).sort()).toEqual(['Galaxy S26', 'Pixel 9']);
    expect([...up.screenshots.keys()].sort()).toEqual(['0/0', '0/1', '1/0', '1/1']);

    const one = await run(config, { overrides: { devices: [{ name: 'Pixel 9' }], app: 'https://builds.example.com/next.apk' } });
    expect(one.outcome.details.devices).toBeUndefined();
    expect(appium.sessions[2]!.caps['appium:app']).toBe('https://builds.example.com/next.apk');
  });

  it('says why no session started', async () => {
    const start = async (config: MobileTestConfig, opts?: Partial<MobileRunOptions>) => (await failure(config, opts)).message;
    appium.behave.refuseSession = 'Could not find a connected Android device in 20000ms';
    expect(await start(test(SIGN_IN))).toBe("The app didn't start: Could not find a connected Android device in 20000ms");
    expect(await start(test(SIGN_IN, { server: { url: `${appium.url}/wd/hub` } }))).toMatch(/is not a WebDriver address\. Appium 1 and most device clouds need \/wd\/hub at the end\.$/);
    expect(await start(test(SIGN_IN, { server: { url: 'http://127.0.0.1:9' } }))).toMatch(/^The app didn't start: Can't reach the device server at http:\/\/127\.0\.0\.1:9: /);
    appium.behave = { hangSession: true };
    expect(await start(test(SIGN_IN), { timeoutMs: 700 })).toMatch(/^The app didn't start: .*: the device did not start$/);
  });

  it('signs in to a device cloud and hides its access key', async () => {
    const cloud = await fakeAppium({ base: '/wd/hub', username: 'rita', password: 'key-4711' });
    try {
      const server = { url: cloud.url, username: 'rita', password: '{{ CLOUD_KEY }}' };
      const { outcome } = await run(test([{ action: 'assert_visible', locator: { id: 'title' } }], { server, variables: { CLOUD_KEY: 'key-4711' } }));
      expect(outcome.status).toBe('up');
      const denied = await failure(test([], { server: { ...server, password: 'wrong' } }));
      expect(denied.message).toBe("The app didn't start: The device server refused the user name or access key");
      const typed = await failure(test([{ action: 'tap', locator: { text: 'key-4711' }, timeoutMs: 400 }], { server, variables: { CLOUD_KEY: 'key-4711' } }));
      expect(typed.details.steps![1]!.error).not.toContain('4711');
    } finally {
      await cloud.close();
    }
    expect(serverAddress({ url: 'https://rita:k%40y@hub.example.com/wd/hub/' })).toEqual({ base: 'https://hub.example.com/wd/hub', authorization: `Basic ${Buffer.from('rita:k@y').toString('base64')}` });
  });

  it('continues after steps that may fail and ends the session when it is cancelled', async () => {
    const soft = await run(test([{ action: 'tap', locator: { id: 'nope' }, timeoutMs: 400, critical: false }, { action: 'assert_visible', locator: { id: 'title' } }]));
    expect(soft.outcome).toMatchObject({ status: 'up' });
    expect(soft.outcome.message).toMatch(/\(1 non-critical step failed\)$/);

    const stop = new AbortController();
    setTimeout(() => stop.abort(), 300);
    const cancelled = await failure(test([{ action: 'tap', locator: { id: 'nope' }, timeoutMs: 10_000 }]), { signal: stop.signal });
    expect(cancelled.message).toMatch(/failed: Cancelled$/);
    expect(appium.sessions.at(-1)!.caps.ended).toBe(true);
  });

  it('keeps screenshots small and does without them where the app forbids them', async () => {
    appium.behave.bigScreenshots = true;
    const { screenshots } = await run(test([]));
    const shot = decodePng(Buffer.from(screenshots.get('0/0')!, 'base64'));
    expect([shot.width, shot.height]).toEqual([540, 1080]);
    appium.behave = { noScreenshots: true };
    expect((await run(test([{ action: 'assert_visible', locator: { id: 'title' } }]))).screenshots.size).toBe(0);
  });
});

describe('what a device shows', () => {
  it('reads the visible texts of both kinds of page source', () => {
    expect(screenTexts('<a text="Fish &amp; chips&#10;&#x20AC;9" content-desc=""/><b label="Pay" name="pay" visible="false"/><c label="Pay" value="1" visible="true"/>')).toEqual(['Fish & chips\n€9', 'Pay', '1']);
  });

  it('leaves small pictures and other formats alone', () => {
    expect(keepableScreenshot('/9j/4AAQ')).toBe('/9j/4AAQ');
    expect(keepableScreenshot('iVBO\nRw0K')).toBe('iVBORw0K');
  });
});
