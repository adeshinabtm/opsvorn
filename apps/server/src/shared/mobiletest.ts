/**
 * Mobile app tests: a monitor of type `mobile` installs a build on a device and walks through it, step
 * by step. The devices belong to an Appium server or a device cloud; Opsvorn speaks the W3C WebDriver
 * protocol to it, from the server or from a private location.
 */
import type { ApiStep } from './synthetics';

export const MOBILE_PLATFORMS = ['android', 'ios'] as const;
export type MobilePlatform = (typeof MOBILE_PLATFORMS)[number];
export const MOBILE_PLATFORM_LABELS: Record<MobilePlatform, string> = { android: 'Android', ios: 'iOS' };

export const MOBILE_ACTIONS = [
  'tap',
  'double_tap',
  'long_press',
  'type',
  'clear',
  'press_key',
  'hide_keyboard',
  'swipe',
  'scroll_to',
  'back',
  'open_link',
  'background',
  'restart_app',
  'rotate',
  'alert',
  'wait',
  'wait_for',
  'extract',
  'http',
  'screenshot',
  'assert_text',
  'assert_attribute',
  'assert_visible',
  'assert_absent',
  'assert_count',
  'assert_screen_contains',
  'assert_screen_not_contains',
] as const;
export type MobileAction = (typeof MOBILE_ACTIONS)[number];

export const MOBILE_ACTION_LABELS: Record<MobileAction, string> = {
  tap: 'Tap',
  double_tap: 'Double-tap',
  long_press: 'Press and hold',
  type: 'Type text',
  clear: 'Clear a field',
  press_key: 'Press a key',
  hide_keyboard: 'Hide the keyboard',
  swipe: 'Swipe',
  scroll_to: 'Scroll to an element',
  back: 'Go back',
  open_link: 'Open a link',
  background: 'Send the app to the background',
  restart_app: 'Restart the app',
  rotate: 'Turn the device',
  alert: 'Answer a system dialog',
  wait: 'Wait',
  wait_for: 'Wait for an element',
  extract: 'Save a value',
  http: 'HTTP request',
  screenshot: 'Take a screenshot',
  assert_text: "Check an element's text",
  assert_attribute: "Check an element's attribute",
  assert_visible: 'Check that an element is visible',
  assert_absent: 'Check that an element is not visible',
  assert_count: 'Count elements',
  assert_screen_contains: 'Check that the screen shows a text',
  assert_screen_not_contains: "Check that the screen doesn't show a text",
};

/** Actions that need an element. `type` without one writes into the focused field. */
export const MOBILE_ELEMENT_ACTIONS: ReadonlySet<MobileAction> = new Set<MobileAction>([
  'tap',
  'double_tap',
  'long_press',
  'clear',
  'scroll_to',
  'wait_for',
  'extract',
  'assert_text',
  'assert_attribute',
  'assert_visible',
  'assert_absent',
  'assert_count',
]);

export const SWIPE_DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
export type SwipeDirection = (typeof SWIPE_DIRECTIONS)[number];
export const ORIENTATIONS = ['portrait', 'landscape'] as const;

/** Keys by name, with Android's key codes; iOS has the ones in IOS_KEYS. */
export const ANDROID_KEYS = {
  enter: 66,
  back: 4,
  home: 3,
  tab: 61,
  delete: 67,
  search: 84,
  recent_apps: 187,
  volume_up: 24,
  volume_down: 25,
  power: 26,
} as const;
export type MobileKey = keyof typeof ANDROID_KEYS;
export const MOBILE_KEYS = Object.keys(ANDROID_KEYS) as MobileKey[];
export const IOS_KEYS = { home: 'home', volume_up: 'volumeup', volume_down: 'volumedown' } as const;
/** Keys iOS types into the focused field instead. */
export const IOS_CHARACTERS: Partial<Record<MobileKey, string>> = { enter: '\n', tab: '\t', delete: '\b' };

/**
 * Ways to find an element, tried in this order: accessibility id, id, text, the platform's own query,
 * XPath. The result tells which one matched.
 */
export const MOBILE_LOCATORS = ['accessibilityId', 'id', 'text', 'query', 'xpath'] as const;
export type MobileLocatorStrategy = (typeof MOBILE_LOCATORS)[number];
export const MOBILE_LOCATOR_LABELS: Record<MobileLocatorStrategy, string> = {
  accessibilityId: 'Accessibility id',
  id: 'Id',
  text: 'Text',
  query: 'Platform query',
  xpath: 'XPath',
};

export interface MobileLocator {
  /** Content description (Android) or accessibility identifier (iOS). */
  accessibilityId?: string;
  /** Resource id (Android, with or without the package) or name (iOS). */
  id?: string;
  /** Text or label of the element, as people see it. An exact match wins over one that contains it. */
  text?: string;
  /** UiSelector (Android) or predicate string (iOS). */
  query?: string;
  xpath?: string;
  /** Only elements whose whole text matches. */
  exact?: boolean;
}

export interface MobileStep {
  action: MobileAction;
  name?: string;
  locator?: MobileLocator;
  /** Text to type, expected text, direction of a swipe, key, link, seconds, orientation. */
  value?: string;
  operator?: string;
  attribute?: string;
  /** `extract`: the variable to set. */
  variable?: string;
  /** `alert`: whether to accept or dismiss the dialog. */
  accept?: boolean;
  /** `http`: a request run from the test location, sharing variables with the other steps. */
  request?: ApiStep;
  timeoutMs?: number;
  continueOnFailure?: boolean;
  /** When false, a failure of this step does not fail the test. Default true. */
  critical?: boolean;
}

export interface MobileDevice {
  /** As the server calls it: "Pixel 8", "iPhone 15 Pro". */
  name?: string;
  /** Version of the operating system: "14", "17.5". */
  version?: string;
  /** One particular device or simulator of the server. */
  udid?: string;
}

export interface MobileTestConfig {
  platform: MobilePlatform;
  server: {
    /** Address of the Appium server or device cloud, with its base path. */
    url: string;
    username?: string;
    /** Password or access key. */
    password?: string;
  };
  /** Build to install: an address the server can download, a path on the server, or a device cloud's id. */
  app?: string;
  /** Package name or bundle id. Enough on its own when the app is on the device already. */
  appId?: string;
  devices?: MobileDevice[];
  /** Further capabilities of the session, such as `bstack:options`. They win over the ones Opsvorn sets. */
  capabilities?: Record<string, unknown>;
  steps: MobileStep[];
  variables?: Record<string, string>;
  /** Keep what the app stored between runs. An installed build is reset otherwise. */
  keepData?: boolean;
  /** Take a screenshot after every step (default true). */
  stepScreenshots?: boolean;
  screenshot?: 'always' | 'on_failure' | 'never';
}

/** What a run says about the device it used. */
export interface MobileRunInfo {
  platform: MobilePlatform;
  device?: string;
  version?: string;
  udid?: string;
  appId?: string;
  appVersion?: string;
  /** The server's name of the session, to find its video or log there. */
  session?: string;
}

export const MAX_MOBILE_STEPS = 100;
export const MAX_MOBILE_DEVICES = 10;
export const DEFAULT_MOBILE_TIMEOUT_MS = 180_000;

export const mobileDeviceLabel = (d: MobileDevice, platform?: MobilePlatform): string =>
  [d.name || d.udid || 'Device', d.version && `(${platform ? `${MOBILE_PLATFORM_LABELS[platform]} ` : ''}${d.version})`].filter(Boolean).join(' ');

export const mobileDeviceMatches = (d: MobileDevice, value: string, platform?: MobilePlatform): boolean =>
  d.name === value || d.udid === value || mobileDeviceLabel(d, platform) === value;

/** What a locator looks for, as people would say it: `"Pay"`, `#pay_button`. */
export function describeMobileLocator(l: MobileLocator | undefined): string {
  const short = (s: string) => (s.length > 50 ? `${s.slice(0, 50)}…` : s);
  if (l?.text) return `"${short(l.text)}"`;
  if (l?.accessibilityId) return `"${short(l.accessibilityId)}"`;
  if (l?.id) return `#${short(l.id.replace(/^.*:id\//, ''))}`;
  if (l?.query) return short(l.query);
  if (l?.xpath) return short(l.xpath);
  return '';
}

export const hasMobileLocator = (l: MobileLocator | undefined): boolean => MOBILE_LOCATORS.some((s) => Boolean(l?.[s]?.trim()));

/** Default name of a step: `Tap "Pay"`. */
export function describeMobileStep(s: MobileStep): string {
  const el = describeMobileLocator(s.locator);
  const v = s.value ?? '';
  const quoted = `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"`;
  const on = (verb: string) => (el ? `${verb} ${el}` : verb);
  switch (s.action) {
    case 'tap':
      return on('Tap');
    case 'double_tap':
      return on('Double-tap');
    case 'long_press':
      return on('Press and hold');
    case 'type':
      return `Type ${quoted}${el ? ` into ${el}` : ''}`;
    case 'clear':
      return on('Clear');
    case 'press_key':
      return `Press ${v.replace(/_/g, ' ') || 'a key'}`;
    case 'hide_keyboard':
      return 'Hide the keyboard';
    case 'swipe':
      return `Swipe ${v || 'up'}`;
    case 'scroll_to':
      return on('Scroll to');
    case 'back':
      return 'Go back';
    case 'open_link':
      return `Open ${v || 'a link'}`;
    case 'background':
      return `Send the app to the background for ${Number(v) || 5}s`;
    case 'restart_app':
      return 'Restart the app';
    case 'rotate':
      return `Turn the device to ${v || 'landscape'}`;
    case 'alert':
      return `${s.accept === false ? 'Dismiss' : 'Accept'} the system dialog`;
    case 'wait':
      return `Wait ${Number(v) || 1000}ms`;
    case 'wait_for':
      return on('Wait for');
    case 'extract':
      return `Save ${s.attribute ? `${s.attribute} of ` : ''}${el || 'an element'} as ${s.variable || 'a variable'}`;
    case 'http':
      return `HTTP ${s.request?.method ?? 'GET'} ${s.request?.url ?? ''}`.trim();
    case 'screenshot':
      return 'Take a screenshot';
    case 'assert_text':
      return `${el || 'Element'} ${operatorText(s.operator)} ${quoted}`;
    case 'assert_attribute':
      return `${s.attribute || 'Attribute'} of ${el || 'element'} ${operatorText(s.operator)} ${quoted}`;
    case 'assert_visible':
      return `${el || 'Element'} is visible`;
    case 'assert_absent':
      return `${el || 'Element'} is not visible`;
    case 'assert_count':
      return `${countText(s.operator)} ${v || '1'} × ${el || 'element'}`;
    case 'assert_screen_contains':
      return `The screen shows ${quoted}`;
    case 'assert_screen_not_contains':
      return `The screen doesn't show ${quoted}`;
  }
}

const OPERATOR_TEXT: Record<string, string> = {
  contains: 'contains',
  equals: 'is',
  matches: 'matches',
  not_contains: "doesn't contain",
  starts_with: 'starts with',
};
const operatorText = (op: string | undefined) => OPERATOR_TEXT[op ?? 'contains'] ?? 'contains';
const COUNT_TEXT: Record<string, string> = { eq: 'Exactly', gte: 'At least', lte: 'At most', gt: 'More than', lt: 'Fewer than' };
const countText = (op: string | undefined) => COUNT_TEXT[op ?? 'eq'] ?? 'Exactly';
