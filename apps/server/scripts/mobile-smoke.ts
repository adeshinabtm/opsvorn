// CI smoke test: a real Android emulator, Appium UiAutomator2 and the Settings app (no external data).
import { runMobileTest } from '../src/checks/mobile';

const result = await runMobileTest({
  platform: 'android',
  server: { url: process.env.OPSVORN_APPIUM_URL || 'http://127.0.0.1:4723' },
  appId: 'com.android.settings',
  devices: [{ name: 'Android Emulator', udid: process.env.OPSVORN_ANDROID_UDID || 'emulator-5554' }],
  capabilities: { 'appium:appActivity': '.Settings', 'appium:noReset': true },
  steps: [
    { action: 'assert_screen_contains', value: 'Settings', timeoutMs: 15_000 },
    { action: 'tap', locator: { text: 'Network & internet', exact: true }, timeoutMs: 10_000 },
    { action: 'assert_screen_contains', value: 'Internet', timeoutMs: 10_000 },
    { action: 'back' },
    { action: 'assert_screen_contains', value: 'Settings', timeoutMs: 10_000 },
  ],
  screenshot: 'always',
}, { timeoutMs: 120_000, collectScreenshots: true });

console.log(result.outcome.message);
if (result.outcome.status !== 'up' || !result.outcome.artifactBase64) {
  console.error(JSON.stringify(result.outcome.details.steps ?? [], null, 2));
  process.exitCode = 1;
}
