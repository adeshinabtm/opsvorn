import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_MOBILE_DEVICES, MAX_MOBILE_STEPS, type MobileDevice, type MobileStep } from '@shared/mobiletest';
import { buildMobileConfig, cleanMobileStep, mobileStepIssue, validateMobileConfig } from '../src/pages/monitors/editors-mobile';
import { isBrowserDevice, mobileDeviceKey, mobileDeviceRunKey, mobileDevicesOf, mobileInfoOf, mobileRunDevice, mobileRunLabel } from '../src/pages/synthetics/mobile';
import { cleanOverrides } from '../src/pages/synthetics/overrides';

const step = (patch: Partial<MobileStep> = {}): MobileStep => ({ action: 'tap', locator: { accessibilityId: 'checkout' }, ...patch });
const config = () => ({ platform: 'android', server: { url: 'https://appium.example.com/wd/hub' }, app: 'https://builds.example.com/app.apk', steps: [step()] });

test('builds a mobile config without losing capabilities or masked credentials', () => {
  const raw = {
    ...config(),
    server: { url: ' https://appium.example.com/wd/hub ', username: ' user ', password: '••••••••' },
    devices: [{ name: ' Pixel 8 ', version: ' 14 ', udid: ' udid-1 ' }, { udid: 'udid-2' }],
    capabilities: { 'bstack:options': { buildName: 'checkout', empty: '', enabled: false }, list: [1, 2] },
    variables: { ACCOUNT: 'value' },
    keepData: true,
    stepScreenshots: false,
  };
  const built = buildMobileConfig(raw, raw);
  assert.equal(validateMobileConfig(built), null);
  assert.deepEqual(built.server, { url: 'https://appium.example.com/wd/hub', username: 'user', password: '••••••••' });
  assert.deepEqual(built.devices, [{ name: 'Pixel 8', version: '14', udid: 'udid-1' }, { udid: 'udid-2' }]);
  assert.deepEqual(built.capabilities, raw.capabilities);
  assert.equal(built.keepData, true);
  assert.equal(built.stepScreenshots, false);
  const never = { ...config(), screenshot: 'never' };
  assert.equal(buildMobileConfig(never, never).stepScreenshots, false);
});

test('rejects invalid capabilities, platform, app and device rows without discarding valid defaults', () => {
  const raw = { ...config(), __capabilitiesText: '{"invalid":' };
  assert.match(validateMobileConfig(buildMobileConfig(raw, raw)) ?? '', /valid JSON/);
  assert.match(validateMobileConfig({ ...config(), platform: 'windows' }) ?? '', /Android or iOS/);
  assert.match(validateMobileConfig({ ...config(), app: undefined }) ?? '', /app build or an app ID/);
  assert.match(validateMobileConfig({ ...config(), devices: [{ version: '14' }] }) ?? '', /Device 1/);
  assert.match(validateMobileConfig({ ...config(), devices: Array.from({ length: MAX_MOBILE_DEVICES + 1 }, () => ({ name: 'Pixel' })) }) ?? '', /at most/);
  assert.match(validateMobileConfig({ ...config(), steps: Array.from({ length: MAX_MOBILE_STEPS + 1 }, () => step()) }) ?? '', /at most/);
  assert.equal(validateMobileConfig({ ...config(), app: undefined, appId: 'com.example.shop' }), null);
});

test('validates mobile actions and their platform-specific keys and locators', () => {
  assert.match(mobileStepIssue({ action: 'tap' }, 'android') ?? '', /element/);
  assert.equal(mobileStepIssue({ action: 'type', value: 'hello' }, 'ios'), null);
  assert.equal(mobileStepIssue({ action: 'press_key', value: 'enter' }, 'ios'), null);
  assert.match(mobileStepIssue({ action: 'press_key', value: 'back' }, 'ios') ?? '', /platform/);
  assert.equal(mobileStepIssue({ action: 'press_key', value: 'back' }, 'android'), null);
  assert.equal(mobileStepIssue({ action: 'assert_count', value: '{{ COUNT }}', locator: { text: 'Row' } }, 'android'), null);
  assert.match(mobileStepIssue({ action: 'assert_count', value: '-1', locator: { text: 'Row' } }, 'android') ?? '', /number/);
  assert.equal(mobileStepIssue({ action: 'open_link', value: 'myapp://checkout' }, 'ios'), null);
  assert.deepEqual(cleanMobileStep({ action: 'assert_text', locator: { text: 'Order', exact: true, xpath: ' ' }, value: 'Complete', attribute: 'unused', variable: 'unused' }),
    { action: 'assert_text', locator: { text: 'Order', exact: true }, value: 'Complete' });
});

test('reads mobile devices and nested run info without confusing browser devices', () => {
  const devices: MobileDevice[] = [{ name: 'Pixel 8', version: '14', udid: 'udid-1' }, { udid: 'udid-2' }];
  assert.deepEqual(mobileDevicesOf({ mobileDevices: devices }), devices);
  assert.deepEqual(mobileDevicesOf({ devices }), devices);
  assert.deepEqual(mobileDevicesOf({ devices: ['desktop', 'android'] }), []);
  assert.equal(mobileDeviceRunKey(devices[0]!), 'udid-1');
  assert.equal(mobileDeviceRunKey(devices[1]!), 'udid-2');
  assert.equal(mobileDeviceRunKey({ name: 'iPhone 15' }), 'iPhone 15');
  assert.notEqual(mobileDeviceKey(devices[0]!), mobileDeviceKey(devices[1]!));
  assert.equal(isBrowserDevice('android'), true);
  assert.equal(isBrowserDevice('Pixel 8'), false);
  const info = mobileInfoOf({ mobile: { platform: 'android', device: 'Pixel 8', version: '14', udid: 'udid-1', appId: 'com.example.shop', appVersion: '1.2' } });
  assert.equal(info?.appId, 'com.example.shop');
  assert.equal(mobileRunLabel(info, 'fallback'), 'Pixel 8 (Android 14)');
  assert.equal(mobileRunLabel(undefined, 'iPhone 15'), 'iPhone 15');
});

test('keeps mobile overrides separate from browser devices and filters empty device rows', () => {
  assert.deepEqual(cleanOverrides({ app: ' https://builds.example.com/app.apk ', devices: ['desktop'], mobileDevices: [{ name: ' Pixel 8 ', version: ' 14 ' }, { version: '17' }, { udid: ' ios-1 ' }] }),
    { app: 'https://builds.example.com/app.apk', devices: ['desktop'], mobileDevices: [{ name: 'Pixel 8', version: '14' }, { udid: 'ios-1' }] });
});

test('selects the complete mobile device for Run now without collapsing identical names or versions', () => {
  const devices = [{ name: 'Pixel 9', version: '16', udid: 'pixel-16' }, { name: 'Pixel 9', version: '15', udid: 'pixel-15' }];
  assert.deepEqual(mobileRunDevice(devices, 1), { name: 'Pixel 9', version: '15', udid: 'pixel-15' });
  assert.equal(mobileRunDevice(devices, null), undefined);
  assert.equal(mobileRunDevice(devices, 2), undefined);
  assert.equal(mobileRunDevice([{ version: '17' }], 0), undefined);
});
