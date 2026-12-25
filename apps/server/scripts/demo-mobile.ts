/**
 * Demo data for mobile RUM and crash reporting (/mobile): Acme Shop for iOS and Android and the
 * React Native "Acme Rewards" app, with 14 days of sessions, views, app starts, releases and
 * crashes. Crashes go through the real intake (`ingestDatadogRum`) as Datadog SDK error events:
 * Apple crash reports, R8-obfuscated Java stacks and minified Hermes stacks, symbolicated with the
 * dSYMs, R8 mappings and source maps uploaded here. The story:
 *
 * - iOS 4.12.0 shipped a promo-code crash that pulls crash-free sessions below 99%, so its monitor
 *   alerts on that version (resolved in 4.12.1). 4.12.1 shipped without the AcmePayments dSYM, so
 *   a payments crash on it is only partly symbolicated.
 * - Android 4.12.1 brought back a cart crash that was resolved in 4.12.0 (a regression); ANRs
 *   cluster on low-end phones.
 * - Rewards 2.4.0 broke the redeem sheet on both iOS and Android: one issue across two platforms.
 *
 * Bulk history goes straight into the mobile tables; crashes and the newest session of each issue
 * (with logs that show up as breadcrumbs) go through the intake. `start()` keeps new sessions
 * arriving over HTTP (POST /api/v2/rum with each app's client token).
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { type ChangeEventInput, recordChangeEvents } from '../src/telemetry/intake/changes';
import { writeLogs } from '../src/telemetry/logs/store';
import { createMobileApp, getMobileAppRows, zMobileAppInput } from '../src/telemetry/mobile/apps';
import { buildDebugLine } from '../src/telemetry/mobile/dwarf';
import { ingestDatadogRum, type IntakeAuth } from '../src/telemetry/mobile/ingest';
import { setIssueStatus } from '../src/telemetry/mobile/issues';
import { buildMachO } from '../src/telemetry/mobile/macho';
import { createMobileMonitor, evaluateMobileMonitorById, zMobileMonitorInput } from '../src/telemetry/mobile/monitors';
import { encodeVlq } from '../src/telemetry/mobile/sourcemap';
import { storeSymbols } from '../src/telemetry/mobile/symbols';
import { rows } from '../src/telemetry/rum/sqlutil';
import type { LogInput } from '../src/telemetry/types';
import type { DemoPillar, DemoSeed } from './demo-kit';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Datadog RUM durations are nanoseconds. */
const NS = 1e6;
const MB = 1024 * 1024;
const ENV = 'prod';
const API = 'https://api.acme.shop';
const HISTORY_DAYS = 14;

type Json = Record<string, unknown>;
type Rng = () => number;

// ------------------------------------------------------------------ randomness

function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const rngFor = (label: string) => mulberry32(parseInt(sha1(label).slice(0, 8), 16));
const seedOf = (r: Rng) => Math.floor(r() * 0x100000000);
const asUuid = (h: string) =>
  `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
/** A v4-shaped UUID derived from a label, so symbol files and crash reports agree. */
const stableUuid = (label: string) => asUuid(sha1(label));
function uuidFrom(r: Rng): string {
  let h = '';
  for (let i = 0; i < 4; i++) h += seedOf(r).toString(16).padStart(8, '0');
  return asUuid(h);
}
const uniform = (r: Rng, a: number, b: number) => a + r() * (b - a);
const randInt = (r: Rng, a: number, b: number) => a + Math.floor(r() * (b - a + 1));
function gauss(r: Rng): number {
  const u = Math.max(r(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}
const lognormal = (r: Rng, median: number, sigma: number) => median * Math.exp(sigma * gauss(r));
function poisson(r: Rng, lambda: number): number {
  if (lambda <= 0) return 0;
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss(r)));
  const limit = Math.exp(-lambda);
  let k = 0;
  let p = r();
  while (p > limit) {
    k++;
    p *= r();
  }
  return k;
}
function weightedIndex(r: Rng, weights: readonly number[]): number {
  const total = weights.reduce((a, b) => a + b, 0);
  let x = r() * total;
  for (let i = 0; i < weights.length; i++) {
    x -= weights[i]!;
    if (x < 0) return i;
  }
  return weights.length - 1;
}
const weighted = <T extends { weight: number }>(r: Rng, items: readonly T[]): T => items[weightedIndex(r, items.map((i) => i.weight))]!;
const pick = <T>(r: Rng, items: readonly T[]): T => items[Math.floor(r() * items.length)]!;
function shuffle<T>(r: Rng, items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}
const hex16 = (n: number) => `0x${n.toString(16).padStart(16, '0')}`;
const round1 = (n: number) => Math.round(n * 10) / 10;
const iso = (ms: number) => new Date(ms).toISOString();

// ------------------------------------------------------------------ apps, devices, screens

type AppKey = 'ios' | 'android' | 'rewards';
type Os = 'iOS' | 'Android';
type Tier = 'high' | 'mid' | 'low';

interface Device {
  model: string;
  brand: string;
  tier: Tier;
  hz: number;
  type: 'mobile' | 'tablet';
  weight: number;
  /** Android versions, most common first. */
  os?: string[];
}
interface Screen {
  name: string;
  load: number;
  weight: number;
  taps: string[];
  /** Paths on the Acme API; a "POST " prefix marks a POST. */
  api: string[];
}
interface Release {
  version: string;
  build: string;
  /** Release time relative to the demo's "now" (-Infinity for the version everyone had before). */
  at: number;
  /** Adoption time constant and the share of users that eventually update. */
  tau: number;
  cap: number;
}
interface AppSpec {
  key: AppKey;
  name: string;
  service: string;
  platform: 'ios' | 'android' | 'react-native';
  source: 'ios' | 'android' | 'react-native';
  bundleId: string;
  perDay: number;
  users: number;
  salt: number;
  iosShare: number;
  /** Newest first; the last one is the base version. */
  releases: Release[];
  screens: Screen[];
}

const IOS_DEVICES: Device[] = [
  { model: 'iPhone 17 Pro', brand: 'Apple', tier: 'high', hz: 120, type: 'mobile', weight: 10 },
  { model: 'iPhone 17', brand: 'Apple', tier: 'high', hz: 120, type: 'mobile', weight: 12 },
  { model: 'iPhone 16', brand: 'Apple', tier: 'high', hz: 60, type: 'mobile', weight: 14 },
  { model: 'iPhone 15 Pro', brand: 'Apple', tier: 'high', hz: 120, type: 'mobile', weight: 12 },
  { model: 'iPhone 14', brand: 'Apple', tier: 'mid', hz: 60, type: 'mobile', weight: 14 },
  { model: 'iPad (10th generation)', brand: 'Apple', tier: 'mid', hz: 60, type: 'tablet', weight: 8 },
  { model: 'iPhone 13', brand: 'Apple', tier: 'low', hz: 60, type: 'mobile', weight: 11 },
  { model: 'iPhone 12', brand: 'Apple', tier: 'low', hz: 60, type: 'mobile', weight: 8 },
  { model: 'iPhone SE (3rd generation)', brand: 'Apple', tier: 'low', hz: 60, type: 'mobile', weight: 5 },
  { model: 'iPhone 11', brand: 'Apple', tier: 'low', hz: 60, type: 'mobile', weight: 6 },
];
const IOS_VERSIONS = [
  { v: '27.2', weight: 35 },
  { v: '27.1', weight: 25 },
  { v: '27.0.1', weight: 12 },
  { v: '26.7', weight: 18 },
  { v: '18.7', weight: 10 },
];
const ANDROID_DEVICES: Device[] = [
  { model: 'Galaxy S25', brand: 'Samsung', tier: 'high', hz: 120, type: 'mobile', weight: 9, os: ['17', '16'] },
  { model: 'Galaxy S24', brand: 'Samsung', tier: 'high', hz: 120, type: 'mobile', weight: 10, os: ['16', '17', '15'] },
  { model: 'Pixel 9', brand: 'Google', tier: 'high', hz: 120, type: 'mobile', weight: 7, os: ['17', '16'] },
  { model: 'Pixel 8a', brand: 'Google', tier: 'high', hz: 120, type: 'mobile', weight: 6, os: ['17', '16', '15'] },
  { model: 'OnePlus 12', brand: 'OnePlus', tier: 'high', hz: 120, type: 'mobile', weight: 4, os: ['16', '15'] },
  { model: 'Galaxy A55', brand: 'Samsung', tier: 'mid', hz: 120, type: 'mobile', weight: 10, os: ['16', '15'] },
  { model: 'Redmi Note 13', brand: 'Xiaomi', tier: 'mid', hz: 120, type: 'mobile', weight: 12, os: ['15', '14'] },
  { model: 'Galaxy A15', brand: 'Samsung', tier: 'low', hz: 90, type: 'mobile', weight: 11, os: ['16', '15', '14'] },
  { model: 'Galaxy A05s', brand: 'Samsung', tier: 'low', hz: 90, type: 'mobile', weight: 7, os: ['15', '14'] },
  { model: 'Redmi 13C', brand: 'Xiaomi', tier: 'low', hz: 90, type: 'mobile', weight: 6, os: ['14', '13'] },
  { model: 'moto g play (2024)', brand: 'Motorola', tier: 'low', hz: 90, type: 'mobile', weight: 5, os: ['15', '14'] },
  { model: 'Galaxy Tab A9', brand: 'Samsung', tier: 'low', hz: 60, type: 'tablet', weight: 4, os: ['15', '14'] },
];
const ANDROID_OS_WEIGHTS = [0.55, 0.3, 0.15];
const COUNTRIES = [
  { code: 'US', weight: 40 },
  { code: 'GB', weight: 10 },
  { code: 'DE', weight: 8 },
  { code: 'CA', weight: 7 },
  { code: 'IN', weight: 7 },
  { code: 'FR', weight: 6 },
  { code: 'BR', weight: 5 },
  { code: 'AU', weight: 4 },
  { code: 'JP', weight: 4 },
  { code: 'NG', weight: 3 },
  { code: 'MX', weight: 3 },
  { code: 'NL', weight: 3 },
];

const SHOP_TAPS = {
  home: ['Search bar', 'Featured banner', 'Category tile'],
  search: ['Filter button', 'Sort menu', 'Product card'],
  product: ['Add to cart', 'Size picker', 'Image gallery'],
  cart: ['Checkout button', 'Quantity stepper'],
  checkout: ['Apply promo code', 'Place order', 'Card number field'],
  orders: ['Order row', 'Track package'],
};
const SHOP_API = {
  home: ['/v2/home/feed', '/v2/recommendations'],
  search: ['/v2/search?q=winter+jacket', '/v2/search/suggestions'],
  product: ['/v2/products/sku-48213', '/v2/products/sku-48213/reviews'],
  cart: ['/v2/cart'],
  checkout: ['POST /v2/promotions/validate', 'POST /v2/payments/intent'],
  orders: ['/v2/orders?limit=50'],
};
const IOS_SCREENS: Screen[] = [
  { name: 'HomeViewController', load: 420, weight: 3, taps: SHOP_TAPS.home, api: SHOP_API.home },
  { name: 'SearchResultsViewController', load: 560, weight: 4, taps: SHOP_TAPS.search, api: SHOP_API.search },
  { name: 'ProductDetailViewController', load: 480, weight: 4, taps: SHOP_TAPS.product, api: SHOP_API.product },
  { name: 'CartViewController', load: 260, weight: 2.5, taps: SHOP_TAPS.cart, api: SHOP_API.cart },
  { name: 'CheckoutViewController', load: 650, weight: 1.6, taps: SHOP_TAPS.checkout, api: SHOP_API.checkout },
  { name: 'OrderHistoryViewController', load: 980, weight: 1, taps: SHOP_TAPS.orders, api: SHOP_API.orders },
  { name: 'AccountViewController', load: 210, weight: 0.8, taps: ['Notifications toggle', 'Sign out'], api: ['/v2/me'] },
];
const ANDROID_SCREENS: Screen[] = [
  { name: 'HomeFragment', load: 520, weight: 3, taps: SHOP_TAPS.home, api: SHOP_API.home },
  { name: 'SearchFragment', load: 640, weight: 4, taps: SHOP_TAPS.search, api: SHOP_API.search },
  { name: 'ProductFragment', load: 560, weight: 4, taps: SHOP_TAPS.product, api: SHOP_API.product },
  { name: 'CartFragment', load: 320, weight: 2.5, taps: SHOP_TAPS.cart, api: SHOP_API.cart },
  { name: 'CheckoutFragment', load: 760, weight: 1.6, taps: SHOP_TAPS.checkout, api: SHOP_API.checkout },
  { name: 'OrdersFragment', load: 700, weight: 1, taps: SHOP_TAPS.orders, api: SHOP_API.orders },
  { name: 'SettingsFragment', load: 240, weight: 0.9, taps: ['Notifications switch', 'Dark mode switch'], api: ['/v2/me/preferences'] },
];
const RN_SCREENS: Screen[] = [
  { name: 'RewardsHome', load: 610, weight: 3, taps: ['Points balance', 'Offer carousel'], api: ['/v2/rewards/balance', '/v2/rewards/featured'] },
  { name: 'OffersList', load: 720, weight: 4, taps: ['Offer card', 'Filter chip'], api: ['/v2/rewards/offers?limit=40'] },
  { name: 'OfferDetail', load: 540, weight: 3.5, taps: ['Redeem button', 'Share offer'], api: ['/v2/rewards/offers/OF-2291'] },
  { name: 'RedeemSheet', load: 380, weight: 2, taps: ['Confirm redeem'], api: ['POST /v2/rewards/redemptions'] },
  { name: 'ActivityFeed', load: 690, weight: 1.5, taps: ['Activity row'], api: ['/v2/rewards/activity?limit=30'] },
  { name: 'Profile', load: 300, weight: 1, taps: ['Edit profile', 'Sign out'], api: ['/v2/me'] },
];

const BASE: Omit<Release, 'version' | 'build'> = { at: -Infinity, tau: 1, cap: 1 };
const APPS: AppSpec[] = [
  {
    key: 'ios',
    name: 'Acme Shop iOS',
    service: 'acme-shop-ios',
    platform: 'ios',
    source: 'ios',
    bundleId: 'com.acme.shop',
    perDay: 420,
    users: 2600,
    salt: 0,
    iosShare: 1,
    releases: [
      { version: '4.12.1', build: '2350', at: -28 * HOUR, tau: 1.5 * DAY, cap: 0.9 },
      { version: '4.12.0', build: '2341', at: -9 * DAY, tau: 2 * DAY, cap: 0.9 },
      { version: '4.11.0', build: '2296', ...BASE },
    ],
    screens: IOS_SCREENS,
  },
  {
    key: 'android',
    name: 'Acme Shop Android',
    service: 'acme-shop-android',
    platform: 'android',
    source: 'android',
    bundleId: 'com.acme.shop',
    perDay: 460,
    users: 3000,
    salt: 100_000,
    iosShare: 0,
    releases: [
      { version: '4.12.1', build: '41201', at: -36 * HOUR, tau: 1.5 * DAY, cap: 0.5 },
      { version: '4.12.0', build: '41200', at: -7 * DAY, tau: 2.5 * DAY, cap: 0.7 },
      { version: '4.11.4', build: '41104', at: -12 * DAY, tau: 3 * DAY, cap: 0.75 },
      { version: '4.11.3', build: '41103', ...BASE },
    ],
    screens: ANDROID_SCREENS,
  },
  {
    key: 'rewards',
    name: 'Acme Rewards',
    service: 'acme-rewards',
    platform: 'react-native',
    source: 'react-native',
    bundleId: 'com.acme.rewards',
    perDay: 220,
    users: 1400,
    salt: 200_000,
    iosShare: 0.45,
    releases: [
      { version: '2.4.0', build: '240', at: -5 * DAY, tau: 1.5 * DAY, cap: 0.85 },
      { version: '2.3.0', build: '230', ...BASE },
    ],
    screens: RN_SCREENS,
  },
];

/** The R8 build id Datadog's Gradle plugin stamps into each Android build. */
const androidBuildId = (build: string) => stableUuid(`acme-shop-android ${build}`);

// ------------------------------------------------------------------ issues

type IssueKey = 'I1' | 'I2' | 'I3' | 'I4' | 'I5' | 'A1' | 'A2' | 'A3' | 'A4' | 'R1' | 'R2';
interface IssueSpec {
  key: IssueKey;
  app: AppKey;
  kind: 'crash' | 'hang' | 'watchdog' | 'anr';
  /** The screen it happens on (null: wherever the user is). */
  screen: string | null;
  rate: (s: SessionPlan) => number;
}
const isFatal = (issue: IssueSpec) => issue.kind === 'crash' || issue.kind === 'watchdog';

const ISSUES: IssueSpec[] = [
  { key: 'I1', app: 'ios', kind: 'crash', screen: 'SearchResultsViewController', rate: () => 0.0015 },
  { key: 'I2', app: 'ios', kind: 'crash', screen: 'CheckoutViewController', rate: (s) => (s.release.version === '4.12.0' ? 0.0105 : 0) },
  { key: 'I3', app: 'ios', kind: 'crash', screen: 'CheckoutViewController', rate: () => 0.0006 },
  { key: 'I4', app: 'ios', kind: 'hang', screen: 'OrderHistoryViewController', rate: (s) => (s.profile.device.tier === 'low' ? 0.007 : 0.0025) },
  { key: 'I5', app: 'ios', kind: 'watchdog', screen: 'ProductDetailViewController', rate: () => 0.0004 },
  { key: 'A1', app: 'android', kind: 'crash', screen: 'CheckoutFragment', rate: () => 0.001 },
  {
    key: 'A2',
    app: 'android',
    kind: 'crash',
    screen: 'CartFragment',
    rate: (s) => (s.release.version.startsWith('4.11.') ? 0.0018 : s.release.version === '4.12.1' ? 0.006 : 0),
  },
  { key: 'A3', app: 'android', kind: 'crash', screen: null, rate: () => 0.0003 },
  { key: 'A4', app: 'android', kind: 'anr', screen: 'SettingsFragment', rate: (s) => (s.profile.device.tier === 'low' ? 0.01 : 0.001) },
  { key: 'R1', app: 'rewards', kind: 'crash', screen: 'RedeemSheet', rate: (s) => (s.release.version === '2.4.0' ? 0.009 : 0) },
  { key: 'R2', app: 'rewards', kind: 'crash', screen: 'OfferDetail', rate: () => 0.0015 },
];
const issue = (key: IssueKey) => ISSUES.find((i) => i.key === key)!;

// ------------------------------------------------------------------ Apple crash reports

type AppleFrame = { image: string; fn: string; n: number } | { image: string; off: number };
const sys = (image: string, fn: string, n: number): AppleFrame => ({ image, fn, n });
const own = (image: 'AcmeShop' | 'AcmePayments', off: number): AppleFrame => ({ image, off });

const APPLE_LOADS: Record<string, number> = {
  'libsystem_kernel.dylib': 0x1f3c20000,
  'libsystem_pthread.dylib': 0x1f8e10000,
  'libsystem_c.dylib': 0x1a8c40000,
  'libc++abi.dylib': 0x1f8d30000,
  'libobjc.A.dylib': 0x197a10000,
  CoreFoundation: 0x19a3f0000,
  Foundation: 0x1991c0000,
  UIKitCore: 0x19c5a0000,
  QuartzCore: 0x19b8e0000,
  GraphicsServices: 0x1dd2b0000,
  'libdispatch.dylib': 0x1a1f60000,
  dyld: 0x1be6c0000,
};
const RUNLOOP: AppleFrame[] = [
  sys('CoreFoundation', '__CFRUNLOOP_IS_CALLING_OUT_TO_A_SOURCE0_PERFORM_FUNCTION__', 28),
  sys('CoreFoundation', '__CFRunLoopDoSource0', 176),
  sys('CoreFoundation', '__CFRunLoopDoSources0', 244),
  sys('CoreFoundation', '__CFRunLoopRun', 828),
  sys('CoreFoundation', 'CFRunLoopRunSpecific', 608),
  sys('GraphicsServices', 'GSEventRunModal', 164),
  sys('UIKitCore', '-[UIApplication _run]', 888),
  sys('UIKitCore', 'UIApplicationMain', 340),
  own('AcmeShop', 0x7484),
  sys('dyld', 'start', 2724),
];
const LAYOUT: AppleFrame[] = [
  sys('UIKitCore', '-[UIView(CALayerDelegate) layoutSublayersOfLayer:]', 1972),
  sys('QuartzCore', 'CA::Layer::layout_if_needed(CA::Transaction*)', 504),
  sys('QuartzCore', 'CA::Layer::layout_and_display_if_needed(CA::Transaction*)', 148),
  sys('QuartzCore', 'CA::Context::commit_transaction(CA::Transaction*, double, double*)', 472),
  sys('QuartzCore', 'CA::Transaction::commit()', 648),
  sys('UIKitCore', '_UIApplicationFlushCATransaction', 52),
  sys('UIKitCore', '_UIUpdateSequenceRun', 84),
  sys('UIKitCore', 'schedulerStepScheduledMainSection', 144),
  sys('UIKitCore', 'runloopSourceCallback', 92),
];
const CONTROL: AppleFrame[] = [
  sys('UIKitCore', '-[UIApplication sendAction:to:from:forEvent:]', 100),
  sys('UIKitCore', '-[UIControl sendAction:to:forEvent:]', 112),
  sys('UIKitCore', '-[UIControl _sendActionsForEvents:withEvent:]', 324),
];
const TOUCH: AppleFrame[] = [
  sys('UIKitCore', '-[UIWindow sendEvent:]', 2880),
  sys('UIKitCore', '-[UIApplication sendEvent:]', 376),
  sys('UIKitCore', '__dispatchPreprocessedEventFromEventQueue', 1048),
  sys('UIKitCore', '__processEventQueue', 4812),
  sys('UIKitCore', 'updateCycleEntry', 160),
  sys('UIKitCore', '_UIUpdateSequenceRun', 84),
  sys('UIKitCore', 'schedulerStepScheduledMainSection', 144),
  sys('UIKitCore', 'runloopSourceCallback', 92),
];
const EVENT_FETCH: AppleFrame[] = [
  sys('libsystem_kernel.dylib', 'mach_msg2_trap', 8),
  sys('libsystem_kernel.dylib', 'mach_msg2_internal', 80),
  sys('libsystem_kernel.dylib', 'mach_msg_overwrite', 436),
  sys('libsystem_kernel.dylib', 'mach_msg', 24),
  sys('CoreFoundation', '__CFRunLoopServiceMachPort', 160),
  sys('CoreFoundation', '__CFRunLoopRun', 1212),
  sys('CoreFoundation', 'CFRunLoopRunSpecific', 608),
  sys('Foundation', '-[NSRunLoop(NSRunLoop) runMode:beforeDate:]', 212),
  sys('Foundation', '-[NSRunLoop(NSRunLoop) runUntilDate:]', 100),
  sys('UIKitCore', '-[UIEventFetcher threadMain]', 104),
  sys('Foundation', '__NSThread__start__', 732),
  sys('libsystem_pthread.dylib', '_pthread_start', 136),
  sys('libsystem_pthread.dylib', 'thread_start', 8),
];
const APPLE_STACKS: Partial<Record<IssueKey, AppleFrame[]>> = {
  I1: [
    own('AcmeShop', 0x4848),
    own('AcmeShop', 0x4484),
    own('AcmeShop', 0x4084),
    sys('UIKitCore', '-[UICollectionView _createPreparedCellForItemAtIndexPath:withLayoutAttributes:applyAttributes:isFocused:notify:]', 1128),
    sys('UIKitCore', '-[UICollectionView _updateVisibleCellsNow:]', 2392),
    sys('UIKitCore', '-[UICollectionView layoutSubviews]', 288),
    ...LAYOUT,
    ...RUNLOOP,
  ],
  I2: [
    sys('CoreFoundation', '__exceptionPreprocess', 164),
    sys('libobjc.A.dylib', 'objc_exception_throw', 60),
    sys('CoreFoundation', '-[__NSPlaceholderDictionary initWithObjects:forKeys:count:]', 728),
    sys('CoreFoundation', '+[NSDictionary dictionaryWithObjects:forKeys:count:]', 52),
    own('AcmeShop', 0x5484),
    own('AcmeShop', 0x5084),
    ...CONTROL,
    sys('UIKitCore', '-[UITextField _resignFirstResponder]', 196),
    sys('UIKitCore', '-[UIResponder _finishResignFirstResponder]', 152),
    ...TOUCH,
    ...RUNLOOP,
  ],
  I3: [own('AcmePayments', 0x8448), own('AcmePayments', 0x8084), ...CONTROL, ...TOUCH, ...RUNLOOP],
  I4: [
    sys('libsystem_kernel.dylib', 'read', 8),
    sys('Foundation', '_NSReadBytesFromFileWithExtendedAttributes', 216),
    sys('Foundation', '-[NSData(NSData) initWithContentsOfFile:options:maxLength:error:]', 132),
    sys('Foundation', '+[NSData(NSData) dataWithContentsOfFile:]', 56),
    own('AcmeShop', 0x6484),
    own('AcmeShop', 0x6084),
    sys('UIKitCore', '-[UIViewController _setViewAppearState:isAnimating:]', 652),
    sys('UIKitCore', '-[UINavigationController _startCustomTransition:]', 1084),
    sys('UIKitCore', '-[UINavigationController _startDeferredTransitionIfNeeded:]', 496),
    sys('UIKitCore', '-[UINavigationController __viewWillLayoutSubviews]', 96),
    sys('UIKitCore', '-[UILayoutContainerView layoutSubviews]', 172),
    ...LAYOUT,
    ...RUNLOOP,
  ],
};
const IOS_EXCEPTIONS: Partial<Record<IssueKey, { type: string; message: string; exception: string; codes: string }>> = {
  I1: {
    type: 'EXC_BAD_ACCESS (SIGSEGV)',
    message: 'KERN_INVALID_ADDRESS at 0x0000000000000018',
    exception: 'EXC_BAD_ACCESS (SIGSEGV)',
    codes: 'KERN_INVALID_ADDRESS at 0x0000000000000018',
  },
  I2: {
    type: 'NSInvalidArgumentException',
    message: '*** -[__NSPlaceholderDictionary initWithObjects:forKeys:count:]: attempt to insert nil object from objects[1]',
    exception: 'EXC_CRASH (SIGABRT)',
    codes: '0x0000000000000000, 0x0000000000000000',
  },
  I3: {
    type: 'EXC_BAD_ACCESS (SIGSEGV)',
    message: 'KERN_INVALID_ADDRESS at 0x0000000000000008',
    exception: 'EXC_BAD_ACCESS (SIGSEGV)',
    codes: 'KERN_INVALID_ADDRESS at 0x0000000000000008',
  },
};

const isOwn = (image: string) => image === 'AcmeShop' || image === 'AcmePayments';

function appleStack(frames: AppleFrame[], loads: Record<string, number>): string {
  return frames
    .map((f, i) => {
      const load = loads[f.image]!;
      const addr = 'off' in f ? load + f.off : load + 0x1000 + (parseInt(sha1(`${f.image}|${f.fn}`).slice(0, 8), 16) % 0x1f0000) + f.n;
      const where = 'off' in f ? `0x${load.toString(16)} + ${f.off}` : `${f.fn} + ${f.n}`;
      return `${String(i).padEnd(4)}${f.image.padEnd(31)} ${hex16(addr)} ${where}`;
    })
    .join('\n');
}

function appleImages(frames: AppleFrame[], loads: Record<string, number>, build: string): Json[] {
  return [...new Set(frames.map((f) => f.image))].map((name) => {
    const mine = isOwn(name);
    const load = loads[name]!;
    return {
      name,
      uuid: stableUuid(mine ? `${name}|${build}` : `apple|${name}`).toUpperCase(),
      arch: mine ? 'arm64' : 'arm64e',
      load_address: hex16(load),
      max_address: hex16(load + (mine ? 0x100000 : 0x400000)),
      is_system: !mine,
    };
  });
}

// ------------------------------------------------------------------ dSYMs

interface DsymFn {
  off: number;
  name: string;
  file: string;
  /** Lines at fn+0, +0x20, +0x48 and +0x80. */
  lines: [number, number, number, number];
}
const ROW_OFFSETS = [0, 0x20, 0x48, 0x80];
const DSYMS: Record<'AcmeShop' | 'AcmePayments', { text: number; size: number; root: string; fns: DsymFn[] }> = {
  AcmeShop: {
    text: 0x100000000,
    size: 0x8000,
    root: '/Users/ci/builds/acme-shop-ios/AcmeShop/',
    fns: [
      { off: 0x4000, name: '-[SearchResultsViewController collectionView:cellForItemAtIndexPath:]', file: 'Search/SearchResultsViewController.m', lines: [212, 214, 218, 221] },
      { off: 0x4400, name: '-[ProductCell configureWithProduct:]', file: 'Search/ProductCell.m', lines: [64, 66, 71, 73] },
      { off: 0x4800, name: '-[ProductImageCache imageForKey:]', file: 'Images/ProductImageCache.m', lines: [88, 90, 97, 99] },
      { off: 0x5000, name: '-[CheckoutViewController promoFieldDidEndEditing:]', file: 'Checkout/CheckoutViewController.m', lines: [301, 303, 306, 309] },
      { off: 0x5400, name: '-[CheckoutViewModel applyPromoCode:]', file: 'Checkout/CheckoutViewModel.m', lines: [142, 145, 151, 153] },
      { off: 0x6000, name: '-[OrderHistoryViewController viewWillAppear:]', file: 'Orders/OrderHistoryViewController.m', lines: [48, 50, 52, 55] },
      { off: 0x6400, name: '-[OrderHistoryStore reloadFromDisk]', file: 'Orders/OrderHistoryStore.m', lines: [77, 80, 84, 86] },
      { off: 0x7000, name: '-[AppDelegate application:didFinishLaunchingWithOptions:]', file: 'App/AppDelegate.m', lines: [24, 27, 31, 35] },
      { off: 0x7400, name: 'main', file: 'App/main.m', lines: [12, 13, 14, 15] },
    ],
  },
  AcmePayments: {
    text: 0,
    size: 0x9000,
    root: '/Users/ci/builds/acme-shop-ios/AcmePayments/',
    fns: [
      { off: 0x8000, name: '-[ACPCardNumberField textFieldDidChange:]', file: 'CardEntry/ACPCardNumberField.m', lines: [118, 120, 122, 126] },
      { off: 0x8400, name: '-[ACPCardNumberFormatter formattedNumber:]', file: 'CardEntry/ACPCardNumberFormatter.m', lines: [33, 35, 41, 44] },
    ],
  },
};

function dsym(image: 'AcmeShop' | 'AcmePayments', build: string): Buffer {
  const d = DSYMS[image];
  const files = [...new Set(d.fns.map((f) => d.root + f.file))];
  const lineRows = d.fns.flatMap((f) => ROW_OFFSETS.map((delta, i) => ({ addr: d.text + f.off + delta, file: files.indexOf(d.root + f.file), line: f.lines[i]! })));
  return buildMachO({
    uuid: stableUuid(`${image}|${build}`),
    textVmaddr: d.text,
    symbols: d.fns.map((f) => ({ name: f.name, addr: d.text + f.off })),
    debugLine: buildDebugLine(files, lineRows, d.text + d.size),
  });
}

// ------------------------------------------------------------------ Android (R8)

const ANR_TYPE = 'com.datadog.android.rum.internal.anr.ANRException';
const MAIN_LOOP = [
  'android.os.Looper.loopOnce(Looper.java:232)',
  'android.os.Looper.loop(Looper.java:317)',
  'android.app.ActivityThread.main(ActivityThread.java:8705)',
  'java.lang.reflect.Method.invoke(Native Method)',
  'com.android.internal.os.RuntimeInit$MethodAndArgsCaller.run(RuntimeInit.java:580)',
  'com.android.internal.os.ZygoteInit.main(ZygoteInit.java:886)',
];
const HANDLER = ['android.os.Handler.handleCallback(Handler.java:959)', 'android.os.Handler.dispatchMessage(Handler.java:100)', ...MAIN_LOOP];
const JAVA_STACKS: Partial<Record<IssueKey, string[]>> = {
  A1: [
    'com.acme.shop.checkout.CheckoutFragment.b(SourceFile:9)',
    'com.acme.shop.checkout.CheckoutFragment.c(SourceFile:4)',
    'y4.f.onChanged(SourceFile:2)',
    'androidx.lifecycle.LiveData.considerNotify(LiveData.java:133)',
    'androidx.lifecycle.LiveData.dispatchingValue(LiveData.java:151)',
    'androidx.lifecycle.LiveData.setValue(LiveData.java:309)',
    'androidx.lifecycle.MutableLiveData.setValue(MutableLiveData.java:50)',
    'androidx.lifecycle.LiveData$1.run(LiveData.java:93)',
    ...HANDLER,
  ],
  A2: [
    'o3.k.a(SourceFile:5)',
    'o3.c.onBindViewHolder(SourceFile:8)',
    'androidx.recyclerview.widget.RecyclerView$Adapter.onBindViewHolder(RecyclerView.java:7254)',
    'androidx.recyclerview.widget.RecyclerView$Adapter.bindViewHolder(RecyclerView.java:7337)',
    'androidx.recyclerview.widget.RecyclerView$Recycler.tryBindViewHolderByDeadline(RecyclerView.java:6194)',
    'androidx.recyclerview.widget.RecyclerView$Recycler.tryGetViewHolderForPositionByDeadline(RecyclerView.java:6460)',
    'androidx.recyclerview.widget.RecyclerView$Recycler.getViewForPosition(RecyclerView.java:6300)',
    'androidx.recyclerview.widget.LinearLayoutManager$LayoutState.next(LinearLayoutManager.java:2330)',
    'androidx.recyclerview.widget.LinearLayoutManager.layoutChunk(LinearLayoutManager.java:1631)',
    'androidx.recyclerview.widget.LinearLayoutManager.fill(LinearLayoutManager.java:1591)',
    'androidx.recyclerview.widget.LinearLayoutManager.onLayoutChildren(LinearLayoutManager.java:668)',
    'androidx.recyclerview.widget.RecyclerView.dispatchLayoutStep2(RecyclerView.java:4741)',
    'androidx.recyclerview.widget.RecyclerView.dispatchLayout(RecyclerView.java:4448)',
    'androidx.recyclerview.widget.RecyclerView.onLayout(RecyclerView.java:5018)',
    'android.view.View.layout(View.java:25295)',
    'android.view.ViewGroup.layout(ViewGroup.java:6460)',
    'android.view.ViewRootImpl.performLayout(ViewRootImpl.java:4528)',
    'android.view.ViewRootImpl.performTraversals(ViewRootImpl.java:3955)',
    'android.view.ViewRootImpl.doTraversal(ViewRootImpl.java:2885)',
    'android.view.ViewRootImpl$TraversalRunnable.run(ViewRootImpl.java:10262)',
    'android.view.Choreographer$CallbackRecord.run(Choreographer.java:1406)',
    'android.view.Choreographer.doCallbacks(Choreographer.java:1015)',
    'android.view.Choreographer.doFrame(Choreographer.java:945)',
    'android.view.Choreographer$FrameDisplayEventReceiver.run(Choreographer.java:1389)',
    ...HANDLER,
  ],
  A3: [
    'android.app.ActivityThread.throwRemoteServiceException(ActivityThread.java:2219)',
    'android.app.ActivityThread$H.handleMessage(ActivityThread.java:2508)',
    'android.os.Handler.dispatchMessage(Handler.java:106)',
    ...MAIN_LOOP,
  ],
  A4: [
    'libcore.io.Linux.fsync(Native Method)',
    'libcore.io.ForwardingOs.fsync(ForwardingOs.java:202)',
    'libcore.io.BlockGuardOs.fsync(BlockGuardOs.java:209)',
    'java.io.FileDescriptor.sync(FileDescriptor.java:73)',
    'android.os.FileUtils.sync(FileUtils.java:256)',
    'android.app.SharedPreferencesImpl.writeToFile(SharedPreferencesImpl.java:787)',
    'android.app.SharedPreferencesImpl$2.run(SharedPreferencesImpl.java:672)',
    'android.app.SharedPreferencesImpl.enqueueDiskWrite(SharedPreferencesImpl.java:691)',
    'android.app.SharedPreferencesImpl$EditorImpl.commit(SharedPreferencesImpl.java:604)',
    'ab.c.a(SourceFile:14)',
    'com.acme.shop.settings.SettingsFragment$a.onCheckedChanged(SourceFile:3)',
    'android.widget.CompoundButton.setChecked(CompoundButton.java:222)',
    'android.widget.CompoundButton.toggle(CompoundButton.java:146)',
    'android.widget.CompoundButton.performClick(CompoundButton.java:151)',
    'android.view.View.performClickInternal(View.java:8033)',
    'android.view.View$PerformClick.run(View.java:31478)',
    ...HANDLER,
  ],
};
const FINALIZER = [
  'java.lang.Object.wait(Native Method)',
  'java.lang.Object.wait(Object.java:405)',
  'java.lang.ref.ReferenceQueue.remove(ReferenceQueue.java:207)',
  'java.lang.ref.ReferenceQueue.remove(ReferenceQueue.java:228)',
  'java.lang.Daemons$FinalizerDaemon.runInternal(Daemons.java:309)',
  'java.lang.Daemons$Daemon.run(Daemons.java:145)',
  'java.lang.Thread.run(Thread.java:1012)',
]
  .map((f) => `\tat ${f}`)
  .join('\n');

function r8Mapping(build: string): string {
  return [
    '# compiler: R8',
    '# compiler_version: 8.7.18',
    '# min_api: 26',
    `# pg_map_id: ${sha1(`r8|${build}`).slice(0, 7)}`,
    '# common_typos_disable',
    '# {"id":"com.android.tools.r8.mapping","version":"2.2"}',
    'com.acme.shop.cart.CartAdapter -> o3.c:',
    '# {"id":"sourceFile","fileName":"CartAdapter.kt"}',
    '    1:12:void onBindViewHolder(androidx.recyclerview.widget.RecyclerView$ViewHolder,int):52:63 -> onBindViewHolder',
    'com.acme.shop.cart.PriceFormatter -> o3.k:',
    '# {"id":"sourceFile","fileName":"PriceFormatter.kt"}',
    '    1:4:java.lang.String format(java.math.BigDecimal,java.util.Currency):22:25 -> a',
    '    5:5:java.lang.String symbolFor(java.util.Currency):45:45 -> a',
    '    5:5:java.lang.String format(java.math.BigDecimal,java.util.Currency):26:26 -> a',
    '    6:9:java.lang.String format(java.math.BigDecimal,java.util.Currency):27:30 -> a',
    'com.acme.shop.checkout.CheckoutFragment -> com.acme.shop.checkout.CheckoutFragment:',
    '# {"id":"sourceFile","fileName":"CheckoutFragment.kt"}',
    '    1:6:void bindSummary(com.acme.shop.checkout.Order):131:136 -> b',
    '    7:12:java.lang.String formatShippingLabel(com.acme.shop.checkout.Order):152:157 -> b',
    '    1:8:void renderOrder(com.acme.shop.checkout.Order):115:122 -> c',
    'com.acme.shop.checkout.CheckoutFragment$observeOrder$1 -> y4.f:',
    '# {"id":"sourceFile","fileName":"CheckoutFragment.kt"}',
    '    1:3:void onChanged(java.lang.Object):95:97 -> onChanged',
    'com.acme.shop.settings.SettingsFragment$bindToggles$1 -> com.acme.shop.settings.SettingsFragment$a:',
    '# {"id":"sourceFile","fileName":"SettingsFragment.kt"}',
    '    1:4:void onCheckedChanged(android.widget.CompoundButton,boolean):86:89 -> onCheckedChanged',
    'com.acme.shop.settings.SettingsRepository -> ab.c:',
    '# {"id":"sourceFile","fileName":"SettingsRepository.kt"}',
    '    1:9:void load():40:48 -> b',
    '    10:16:void save(java.lang.String,boolean):54:60 -> a',
    '',
  ].join('\n');
}

// ------------------------------------------------------------------ React Native (Hermes) source maps

interface JsFrame {
  raw: string;
  /** 1-based column in the Android 2.4.0 bundle; other bundles are shifted. */
  col: number;
  src: number;
  line: number;
  ocol: number;
  /** The identifier the source map records at this call site: the function of the frame above. */
  name?: string;
}
const JS_STACKS: Partial<Record<IssueKey, JsFrame[]>> = {
  R1: [
    { raw: 'c', col: 184212, src: 0, line: 41, ocol: 22 },
    { raw: 'u', col: 184390, src: 1, line: 18, ocol: 11, name: 'tierLabel' },
    { raw: 'p', col: 185012, src: 2, line: 57, ocol: 20, name: 'buildRedeemSummary' },
    { raw: 'onPress', col: 186455, src: 2, line: 112, ocol: 23, name: 'confirmRedeem' },
    { raw: '_performTransitionSideEffects', col: 412035, src: 3, line: 720, ocol: 8, name: 'onPress' },
    { raw: '_receiveSignal', col: 411244, src: 3, line: 600, ocol: 10, name: '_performTransitionSideEffects' },
    { raw: 'onResponderRelease', col: 410318, src: 3, line: 486, ocol: 10, name: '_receiveSignal' },
    { raw: 'executeDispatch', col: 952117, src: 4, line: 1100, ocol: 4 },
    { raw: 'dispatchEvent', col: 953090, src: 4, line: 1300, ocol: 6, name: 'executeDispatch' },
  ],
  R2: [
    { raw: 'Bh', col: 700412, src: 4, line: 2240, ocol: 12 },
    { raw: 'Ik', col: 741503, src: 4, line: 9561, ocol: 10, name: 'createTextInstance' },
    { raw: 'Jk', col: 744877, src: 4, line: 10411, ocol: 18, name: 'completeWork' },
    { raw: 'Qk', col: 743009, src: 4, line: 10285, ocol: 14, name: 'completeUnitOfWork' },
    { raw: 'Xk', col: 742716, src: 4, line: 10230, ocol: 8, name: 'performUnitOfWork' },
    { raw: 'Vk', col: 742301, src: 4, line: 10185, ocol: 6, name: 'workLoopSync' },
    { raw: 'Rk', col: 739984, src: 4, line: 9930, ocol: 4, name: 'renderRootSync' },
    { raw: 'performSyncWorkOnRoot', col: 738822, src: 4, line: 9821, ocol: 6, name: 'performWorkOnRoot' },
  ],
};
const RN_SOURCES = [
  'src/rewards/selectors.ts',
  'src/rewards/redeem.ts',
  'src/screens/RedeemSheet.tsx',
  'node_modules/react-native/Libraries/Pressability/Pressability.js',
  'node_modules/react-native/Libraries/Renderer/implementations/ReactFabric-prod.js',
];
const RN_NAMES = [
  'tierLabel',
  'buildRedeemSummary',
  'confirmRedeem',
  'onPress',
  '_performTransitionSideEffects',
  '_receiveSignal',
  'executeDispatch',
  'createTextInstance',
  'completeWork',
  'completeUnitOfWork',
  'performUnitOfWork',
  'workLoopSync',
  'renderRootSync',
  'performWorkOnRoot',
];
function sparseSource(lines: Record<number, string>): string {
  const last = Math.max(...Object.keys(lines).map(Number));
  return `${Array.from({ length: last }, (_, i) => lines[i + 1] ?? '').join('\n')}\n`;
}
const RN_CONTENT: (string | null)[] = [
  sparseSource({
    1: "import { formatPoints } from '../format';",
    2: "import type { Offer } from './types';",
    33: 'export const offerPoints = (offer: Offer): number =>',
    34: '  Math.round(offer.basePoints * (offer.multiplier ?? 1));',
    36: 'export function tierLabel(offer: Offer): string {',
    37: '  const points = formatPoints(offerPoints(offer));',
    38: '  if (offer.partner) {',
    39: '    return `${offer.partner.name} · ${points}`;',
    40: '  }',
    41: '  return `${offer.tier.name} · ${points}`;',
    42: '}',
    44: 'export function isExpired(offer: Offer, now = Date.now()): boolean {',
    45: '  return offer.expiresAt !== null && Date.parse(offer.expiresAt) <= now;',
    46: '}',
  }),
  sparseSource({
    12: "import { offerPoints, tierLabel } from './selectors';",
    13: "import type { Offer, RedeemSummary } from './types';",
    15: '/** What the redeem sheet shows before the user confirms. */',
    16: 'export function buildRedeemSummary(offer: Offer, balance: number): RedeemSummary {',
    17: '  return {',
    18: '    title: tierLabel(offer),',
    19: '    cost: offerPoints(offer),',
    20: '    remaining: balance - offerPoints(offer),',
    21: '    expiresAt: offer.expiresAt,',
    22: '  };',
    23: '}',
  }),
  sparseSource({
    1: "import React, { useState } from 'react';",
    2: "import { View } from 'react-native';",
    3: "import { useNavigation } from '@react-navigation/native';",
    4: "import { Button, OfferSummary, Sheet } from '../components';",
    5: "import { buildRedeemSummary } from '../rewards/redeem';",
    6: "import { redeemOffer, useAnalytics, useRewardsBalance } from '../rewards/hooks';",
    47: 'export function RedeemSheet({ route }: RedeemSheetProps) {',
    49: '  const balance = useRewardsBalance();',
    50: '  const [busy, setBusy] = useState(false);',
    51: '  const navigation = useNavigation();',
    52: '  const { track } = useAnalytics();',
    53: '  const offer = route.params.offer;',
    55: '  async function confirmRedeem(selected: Offer) {',
    56: '    setBusy(true);',
    57: '    const summary = buildRedeemSummary(selected, balance);',
    58: "    track('redeem_confirmed', { offerId: selected.id, cost: summary.cost });",
    59: '    await redeemOffer(selected.id);',
    60: '    setBusy(false);',
    61: '    navigation.goBack();',
    62: '  }',
    104: '  return (',
    105: '    <Sheet title="Redeem offer" onClose={navigation.goBack}>',
    106: '      <OfferSummary offer={offer} balance={balance} />',
    107: '      <Button',
    108: '        title="Redeem"',
    109: '        variant="primary"',
    110: '        disabled={busy}',
    111: '        accessibilityLabel="Confirm redeem"',
    112: '        onPress={() => confirmRedeem(offer)}',
    113: '      />',
    114: '    </Sheet>',
    115: '  );',
    116: '}',
  }),
  null,
  null,
];
/** Each version and platform ships its own bundle, so the same function sits at a different column. */
const BUNDLE_SHIFT: Record<string, number> = { 'android 2.3.0': -2310, 'android 2.4.0': 0, 'ios 2.3.0': -1782, 'ios 2.4.0': 1206 };
const bundleShift = (os: Os, version: string) => BUNDLE_SHIFT[`${os === 'iOS' ? 'ios' : 'android'} ${version}`] ?? 0;
const bundleName = (os: Os) => (os === 'iOS' ? 'main.jsbundle' : 'index.android.bundle');

function rnSourceMap(os: Os, version: string): string {
  const shift = bundleShift(os, version);
  const segments = Object.values(JS_STACKS)
    .flatMap((frames) => frames ?? [])
    .map((f) => ({ ...f, gen: f.col + shift - 1 }))
    .sort((a, b) => a.gen - b.gen);
  let pc = 0;
  let ps = 0;
  let pl = 0;
  let po = 0;
  let pn = 0;
  const mappings = segments.map((s) => {
    const values = [s.gen - pc, s.src - ps, s.line - 1 - pl, s.ocol - po];
    [pc, ps, pl, po] = [s.gen, s.src, s.line - 1, s.ocol];
    if (s.name) {
      const n = RN_NAMES.indexOf(s.name);
      values.push(n - pn);
      pn = n;
    }
    return encodeVlq(values);
  });
  return JSON.stringify({ version: 3, file: bundleName(os), sources: RN_SOURCES, sourcesContent: RN_CONTENT, names: RN_NAMES, mappings: mappings.join(',') });
}

// ------------------------------------------------------------------ crash payloads (error.*)

function iosCrashError(key: IssueKey, build: string, r: Rng): Json {
  if (key === 'I5') {
    return {
      type: 'WatchdogTermination',
      category: 'Watchdog Termination',
      message: 'The operating system watchdog terminated the application.',
      source: 'source',
      source_type: 'ios',
      is_crash: true,
    };
  }
  const loads: Record<string, number> = {
    ...APPLE_LOADS,
    AcmeShop: 0x102000000 + 0x4000 * randInt(r, 0, 255),
    AcmePayments: 0x108000000 + 0x4000 * randInt(r, 0, 255),
  };
  const frames = APPLE_STACKS[key]!;
  const stack = appleStack(frames, loads);
  const threads = [
    { name: 'Thread 0', crashed: true, stack, state: 'running' },
    { name: 'Thread 1', crashed: false, stack: appleStack(EVENT_FETCH, loads) },
  ];
  const binaryImages = appleImages([...frames, ...EVENT_FETCH], loads, build);
  if (key === 'I4') {
    return { type: 'App Hang', category: 'App Hang', message: 'App Hang', source: 'source', source_type: 'ios', is_crash: false, stack, threads, binary_images: binaryImages };
  }
  const x = IOS_EXCEPTIONS[key]!;
  return {
    type: x.type,
    category: 'Exception',
    message: x.message,
    source: 'source',
    source_type: 'ios',
    is_crash: true,
    stack,
    threads,
    binary_images: binaryImages,
    was_truncated: false,
    meta: {
      code_type: 'arm64',
      exception_type: x.exception,
      exception_codes: x.codes,
      process: `AcmeShop [${randInt(r, 300, 9999)}]`,
      parent_process: 'launchd [1]',
      path: `/private/var/containers/Bundle/Application/${uuidFrom(r).toUpperCase()}/AcmeShop.app/AcmeShop`,
      incident_identifier: uuidFrom(r).toUpperCase(),
    },
  };
}

const ANDROID_ERRORS: Partial<Record<IssueKey, { type: string; message: (r: Rng) => string }>> = {
  A1: {
    type: 'java.lang.IllegalStateException',
    message: (r) => `Order ${uuidFrom(r)} has no shipping address (checksum 0x${seedOf(r).toString(16).padStart(8, '0')})`,
  },
  A2: {
    type: 'java.lang.NullPointerException',
    message: () => "Attempt to invoke virtual method 'java.lang.String java.util.Currency.getSymbol()' on a null object reference",
  },
  A3: { type: 'android.app.RemoteServiceException$CannotDeliverBroadcastException', message: () => "can't deliver broadcast" },
  A4: { type: ANR_TYPE, message: () => 'Application Not Responding' },
};

function androidCrashError(key: IssueKey, r: Rng): Json {
  const e = ANDROID_ERRORS[key]!;
  const message = e.message(r);
  const stack = [`${e.type}: ${message}`, ...JAVA_STACKS[key]!.map((f) => `\tat ${f}`)].join('\n');
  const anr = key === 'A4';
  return {
    type: e.type,
    category: anr ? 'ANR' : 'Exception',
    message,
    source: 'source',
    source_type: 'android',
    is_crash: !anr,
    stack,
    threads: [
      { name: 'main', crashed: true, state: 'runnable', stack },
      { name: 'FinalizerDaemon', crashed: false, state: 'waiting', stack: FINALIZER },
    ],
  };
}

const RN_ERRORS: Partial<Record<IssueKey, { type: string; message: string }>> = {
  R1: { type: 'TypeError', message: "Cannot read property 'name' of undefined" },
  R2: { type: 'Invariant Violation', message: 'Text strings must be rendered within a <Text> component.' },
};

function rnCrashError(key: IssueKey, os: Os, version: string, r: Rng): Json {
  const e = RN_ERRORS[key]!;
  const shift = bundleShift(os, version);
  const file =
    os === 'iOS' ? `/private/var/containers/Bundle/Application/${uuidFrom(r).toUpperCase()}/AcmeRewards.app/main.jsbundle` : 'index.android.bundle';
  const stack = [`${e.type}: ${e.message}`, ...JS_STACKS[key]!.map((f) => `    at ${f.raw} (address at ${file}:1:${f.col + shift})`)].join('\n');
  return { type: e.type, category: 'Exception', message: e.message, source: 'source', source_type: 'react-native', is_crash: true, stack };
}

// ------------------------------------------------------------------ session plans

interface Profile {
  os: Os;
  osVersion: string;
  device: Device;
  country: string;
  /** Where this user sits in the update queue: low values update first. */
  q: number;
}
interface AppRt {
  spec: AppSpec;
  id: string;
  /** The app's name in Opsvorn (the spec's name, or "Name (2)" when that one was taken). */
  name: string;
  clientToken: string;
  auth: IntakeAuth;
  /** The demo's "now": release times and history are relative to it. */
  anchor: number;
  profiles: Map<number, Profile>;
}
interface ViewMetrics {
  load: number;
  frozen: number;
  slow: number;
  refreshAvg: number;
  refreshMin: number;
  cpu: number;
  memAvg: number;
  memMax: number;
  docVersion: number;
  actions: number;
  resources: number;
  errors: number;
  crashes: number;
}
interface ViewPlan {
  id: string;
  name: string;
  start: number;
  end: number;
  m: ViewMetrics | null;
}
interface CrashPlan {
  issue: IssueSpec;
  ts: number;
  view: number;
  /** error.id, which the intake stores as the crash's event id. */
  id: string;
  seed: number;
  freezeMs?: number;
}
interface HandledErr {
  view: number;
  ts: number;
  kind: number;
  id: string;
}
interface SessionPlan {
  id: string;
  seed: number;
  start: number;
  end: number;
  release: Release;
  profile: Profile;
  userId: string | null;
  wifi: boolean;
  views: ViewPlan[];
  crash: CrashPlan | null;
  pinned: boolean;
  errors: HandledErr[];
  startType: 'cold' | 'warm';
  startMs: number;
  /** Sent through the intake with every event (and story logs) instead of bulk rows. */
  full: boolean;
}

function makeProfile(spec: AppSpec, r: Rng): Profile {
  const os: Os = r() < spec.iosShare ? 'iOS' : 'Android';
  const country = weighted(r, COUNTRIES).code;
  if (os === 'iOS') {
    const device = weighted(r, IOS_DEVICES);
    let osVersion = weighted(r, IOS_VERSIONS).v;
    if (device.model.startsWith('iPhone 17') && osVersion.startsWith('18.')) osVersion = '26.7';
    return { os, osVersion, device, country, q: r() };
  }
  const device = weighted(r, ANDROID_DEVICES);
  const versions = device.os!;
  return { os, osVersion: versions[weightedIndex(r, ANDROID_OS_WEIGHTS.slice(0, versions.length))]!, device, country, q: r() };
}

/** The version a user with update propensity `q` runs at time `t`. */
function releaseAt(spec: AppSpec, t: number, q: number, anchor: number): Release {
  let cum = 0;
  let remaining = 1;
  for (const rel of spec.releases) {
    if (rel.at === -Infinity) return rel;
    const dt = t - (anchor + rel.at);
    if (dt <= 0) continue;
    const share = rel.cap * (1 - Math.exp(-dt / rel.tau)) * remaining;
    cum += share;
    remaining -= share;
    if (q < cum) return rel;
  }
  return spec.releases[spec.releases.length - 1]!;
}

const VIEW_COUNTS = [0.5, 0.25, 0.13, 0.07, 0.03, 0.02];

function buildSession(app: AppRt, seed: number, start: number, limit: number): SessionPlan | null {
  const { spec } = app;
  const r = mulberry32(seed);
  const duration = Math.min(45 * MIN, Math.max(8_000, lognormal(r, 3 * MIN, 0.9)));
  const end = Math.round(Math.min(start + duration, limit));
  if (end - start < 3_000) return null;
  let userId: string | null = null;
  let profile: Profile;
  if (r() < 0.7) {
    const idx = Math.floor(spec.users * r() ** 2.2);
    userId = `u-${(((idx + 1 + spec.salt) * 2654435761) >>> 0).toString(16)}`;
    profile = app.profiles.get(idx) ?? makeProfile(spec, rngFor(`${spec.key}|user|${idx}`));
    app.profiles.set(idx, profile);
  } else {
    profile = makeProfile(spec, r);
  }
  const names = [spec.screens[0]!.name];
  const count = 1 + weightedIndex(r, VIEW_COUNTS);
  while (names.length < count) {
    const prev = names[names.length - 1];
    names.push(weighted(r, spec.screens.filter((x) => x.name !== prev)).name);
  }
  const gaps = names.map(() => -Math.log(Math.max(r(), 1e-9)));
  const total = gaps.reduce((a, b) => a + b, 0);
  let acc = 0;
  const views = names.map((name, i): ViewPlan => {
    const viewStart = start + Math.round(((end - start) * acc) / total);
    acc += gaps[i]!;
    return { id: uuidFrom(r), name, start: viewStart, end: 0, m: null };
  });
  return {
    id: uuidFrom(r),
    seed,
    start,
    end,
    release: releaseAt(spec, start, profile.q, app.anchor),
    profile,
    userId,
    wifi: r() < 0.65,
    views,
    crash: null,
    pinned: false,
    errors: [],
    startType: 'cold',
    startMs: 0,
    full: false,
  };
}

/** 14 days of sessions with a daily cycle (evening peak) and a weekend bump. */
function generateSessions(app: AppRt): SessionPlan[] {
  const { spec, anchor } = app;
  const r = rngFor(`mobile-demo|${spec.key}|sessions`);
  const from = anchor - HISTORY_DAYS * DAY;
  const out: SessionPlan[] = [];
  for (let h = Math.floor(from / HOUR) * HOUR; h < anchor; h += HOUR) {
    const date = new Date(h);
    const w = 0.6 + 0.4 * Math.cos((2 * Math.PI * (date.getUTCHours() - 20)) / 24);
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6;
    const rate = (spec.perDay / 24) * (w / 0.6) * (weekend ? 1.12 : 1);
    const n = Math.floor(rate) + (r() < rate - Math.floor(rate) ? 1 : 0);
    for (let i = 0; i < n; i++) {
      const seed = seedOf(r);
      const start = Math.round(h + r() * HOUR);
      if (start < from || start > anchor - 10_000) continue;
      const s = buildSession(app, seed, start, anchor - 5_000);
      if (s) out.push(s);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

const newCrash = (iss: IssueSpec): CrashPlan => ({ issue: iss, ts: 0, view: 0, id: '', seed: 0 });

/** Spreads crashes evenly: an error-diffusion accumulator per issue, version and device tier. */
function place(app: AppRt, sessions: SessionPlan[]): void {
  const r = rngFor(`mobile-demo|${app.spec.key}|place`);
  const acc = new Map<string, number>();
  const issues = ISSUES.filter((i) => i.app === app.spec.key);
  for (const s of sessions) {
    for (const iss of issues) {
      const p = iss.rate(s);
      if (p <= 0) continue;
      const k = `${iss.key}|${s.release.version}|${s.profile.device.tier}`;
      let a = (acc.get(k) ?? r()) + p * (0.5 + r());
      if (a >= 1 && !s.crash) {
        s.crash = newCrash(iss);
        a -= 1;
      }
      acc.set(k, a);
    }
  }
}

interface EnsureTarget {
  name: string;
  issue: IssueKey;
  pred?: (s: SessionPlan) => boolean;
  window?: (s: SessionPlan) => boolean;
}

/** Makes sure the story has the crash it needs, preferring a natural one; returns the pinned session. */
function ensure(app: AppRt, sessions: SessionPlan[], t: EnsureTarget): SessionPlan | null {
  const iss = issue(t.issue);
  const pred = t.pred ?? (() => true);
  const win = t.window ?? ((s: SessionPlan) => s.start < app.anchor - DAY);
  const natural = sessions.filter((s) => s.crash?.issue.key === t.issue && pred(s));
  const candidates = sessions.filter((s) => !s.crash && iss.rate(s) > 0 && pred(s));
  const chosen =
    natural.filter(win).pop() ?? candidates.filter(win).pop() ?? natural[natural.length - 1] ?? candidates[candidates.length - 1] ?? null;
  if (!chosen) return null;
  if (!chosen.crash) chosen.crash = newCrash(iss);
  chosen.pinned = true;
  return chosen;
}

function storyTargets(app: AppRt): EnsureTarget[] {
  const a = app.anchor;
  const targets: EnsureTarget[] = [];
  if (app.spec.key === 'android') {
    targets.push(
      { name: 'A2-regression', issue: 'A2', pred: (s) => s.release.version === '4.12.1', window: (s) => s.start >= a - 36 * HOUR && s.start < a - DAY },
      { name: 'A3-ignored', issue: 'A3', pred: (s) => s.end < a - 6 * DAY },
      { name: 'A2-resolved', issue: 'A2', pred: (s) => s.release.version.startsWith('4.11.') && s.end < a - 8 * DAY },
    );
  } else if (app.spec.key === 'ios') {
    targets.push(
      { name: 'I3-missing-dsym', issue: 'I3', pred: (s) => s.release.build === '2350', window: (s) => s.start >= a - 28 * HOUR && s.start < a - DAY },
      { name: 'I3-symbolicated', issue: 'I3', pred: (s) => s.release.build !== '2350' },
      { name: 'I2-resolved', issue: 'I2', pred: (s) => s.release.version === '4.12.0' && s.end < a - 2 * DAY },
    );
  } else {
    targets.push({ name: 'R1-ios', issue: 'R1', pred: (s) => s.profile.os === 'iOS' }, { name: 'R1-android', issue: 'R1', pred: (s) => s.profile.os === 'Android' });
  }
  for (const iss of ISSUES) if (iss.app === app.spec.key) targets.push({ name: iss.key, issue: iss.key });
  return targets;
}

/**
 * Pins the monitor outcomes regardless of when the demo runs: crash-free sessions on iOS 4.12.0
 * stay under 99% over the last 24 hours, every other release stays above it, and Android ANRs stay
 * under the ANR monitor's threshold. The 30-minute margins absorb the time seeding takes.
 */
function calibrate(app: AppRt, sessions: SessionPlan[], r: Rng): void {
  if (app.spec.key === 'rewards') return;
  const outer = app.anchor - DAY - 30 * MIN;
  const inner = app.anchor - DAY + 30 * MIN;
  const recent = sessions.filter((s) => s.start >= outer);
  const fatal = (s: SessionPlan) => !!s.crash && isFatal(s.crash.issue);
  for (const rel of app.spec.releases) {
    const list = recent.filter((s) => s.release.version === rel.version);
    const innerList = list.filter((s) => s.start >= inner);
    if (app.spec.key === 'ios' && rel.version === '4.12.0') {
      const need = Math.max(4, Math.ceil(0.0135 * list.length));
      let have = innerList.filter(fatal).length;
      for (const s of shuffle(r, innerList.filter((x) => !x.crash))) {
        if (have >= need) break;
        s.crash = newCrash(issue('I2'));
        have++;
      }
      continue;
    }
    const limit = Math.max(1, Math.floor(0.008 * Math.max(innerList.length, 100)));
    const crashed = list.filter(fatal);
    let excess = crashed.length - limit;
    for (const s of shuffle(r, crashed.filter((x) => !x.pinned))) {
      if (excess-- <= 0) break;
      s.crash = null;
    }
  }
  if (app.spec.key === 'android') {
    const cap = Math.floor(0.004 * recent.filter((s) => s.start >= inner).length);
    const anrs = recent.filter((s) => s.crash?.issue.kind === 'anr');
    let excess = anrs.length - cap;
    for (const s of shuffle(r, anrs.filter((x) => !x.pinned))) {
      if (excess-- <= 0) break;
      s.crash = null;
    }
  }
}

/** Puts the crash on its screen at a concrete time; fatal crashes end the session. */
function materialize(s: SessionPlan): void {
  const c = s.crash;
  if (!c) return;
  const r = mulberry32((s.seed ^ 0x2545f491) >>> 0);
  const screen = c.issue.screen;
  if (screen) {
    if (s.views.length === 1) {
      s.views.push({ id: uuidFrom(r), name: screen, start: Math.round(s.start + uniform(r, 0.3, 0.6) * (s.end - s.start)), end: 0, m: null });
    } else if (s.views[s.views.length - 2]!.name === screen) {
      s.views.pop();
    } else {
      s.views[s.views.length - 1]!.name = screen;
    }
  }
  c.view = s.views.length - 1;
  const last = s.views[c.view]!;
  c.ts = c.issue.kind === 'watchdog' ? s.end : Math.round(last.start + uniform(r, 0.35, 0.9) * (s.end - last.start));
  c.id = uuidFrom(r);
  c.seed = seedOf(r);
  if (c.issue.kind === 'hang') c.freezeMs = Math.round(uniform(r, 2000, 6000));
  if (c.issue.kind === 'crash') s.end = Math.min(s.end, c.ts + 250);
}

const TIER_LOAD: Record<Tier, number> = { high: 0.8, mid: 1, low: 1.6 };
const TIER_FROZEN: Record<Tier, number> = { high: 0.2, mid: 0.5, low: 1.5 };
const TIER_SLOW: Record<Tier, number> = { high: 3, mid: 6, low: 14 };

function coldStartMedian(spec: AppSpec, s: SessionPlan): number {
  const low = s.profile.device.tier === 'low';
  if (spec.key === 'ios') return low ? 1500 : 1100;
  if (spec.key === 'android') return (low ? 2600 : 1400) * (s.release.version.startsWith('4.12.') ? 1.12 : 1);
  return 1900;
}

/** View vitals, handled errors and the app start. */
function finalize(spec: AppSpec, s: SessionPlan): void {
  const r = mulberry32((s.seed ^ 0x5bd1e995) >>> 0);
  const d = s.profile.device;
  s.views.forEach((v, i) => {
    v.end = i + 1 < s.views.length ? s.views[i + 1]!.start : s.end;
  });
  const memMedian = (s.profile.os === 'iOS' ? 165 : 210) + (spec.platform === 'react-native' ? 70 : 0);
  for (const v of s.views) {
    const screen = spec.screens.find((x) => x.name === v.name)!;
    const minutes = Math.max(0, v.end - v.start) / MIN;
    const memAvg = lognormal(r, memMedian, 0.25) * MB;
    v.m = {
      load: Math.round(lognormal(r, screen.load * TIER_LOAD[d.tier], 0.3)),
      frozen: poisson(r, TIER_FROZEN[d.tier] * minutes),
      slow: poisson(r, TIER_SLOW[d.tier] * minutes),
      refreshAvg: round1(d.hz - uniform(r, 0.3, d.hz * 0.06)),
      refreshMin: round1(d.hz * uniform(r, 0.45, 0.8)),
      cpu: round1(lognormal(r, 18 * (d.tier === 'low' ? 1.4 : 1), 0.4)),
      memAvg: Math.round(memAvg),
      memMax: Math.round(memAvg * uniform(r, 1.15, 1.6)),
      docVersion: randInt(r, 3, 12),
      actions: randInt(r, 1, 3),
      resources: randInt(r, 1, 3),
      errors: 0,
      crashes: 0,
    };
  }
  const lastView = s.crash ? s.crash.view : s.views.length - 1;
  if (r() < 0.06) {
    const n = randInt(r, 1, 2);
    for (let k = 0; k < n; k++) {
      const vi = randInt(r, 0, lastView);
      const v = s.views[vi]!;
      const hi = s.crash && vi === s.crash.view ? s.crash.ts - 100 : v.end;
      if (hi - v.start < 300) continue;
      s.errors.push({ view: vi, ts: Math.round(uniform(r, v.start + 100, hi)), kind: randInt(r, 0, 2), id: uuidFrom(r) });
      v.m!.errors++;
    }
  }
  if (s.crash) {
    const m = s.views[s.crash.view]!.m!;
    m.errors++;
    if (isFatal(s.crash.issue)) m.crashes = 1;
  }
  s.startType = r() < 0.3 ? 'warm' : 'cold';
  s.startMs = Math.round(lognormal(r, coldStartMedian(spec, s), 0.35) * (s.startType === 'warm' ? 0.35 : 1));
}

/** The newest crash of each issue (and of I3 with and without its dSYM) is sent in full, with logs. */
function pickFullSessions(sessions: SessionPlan[]): void {
  const newest = new Map<string, SessionPlan>();
  for (const s of sessions) {
    if (!s.crash) continue;
    const key = s.crash.issue.key === 'I3' ? `I3|${s.release.build === '2350'}` : s.crash.issue.key;
    const prev = newest.get(key);
    if (!prev || s.crash.ts > prev.crash!.ts) newest.set(key, s);
  }
  for (const s of newest.values()) s.full = true;
}

/** Every session for one app, with crashes placed, the story pinned and vitals filled in. */
function planApp(app: AppRt): { sessions: SessionPlan[]; pins: Map<string, SessionPlan> } {
  const sessions = generateSessions(app);
  place(app, sessions);
  const pins = new Map<string, SessionPlan>();
  for (const t of storyTargets(app)) {
    const s = ensure(app, sessions, t);
    if (s) pins.set(t.name, s);
  }
  calibrate(app, sessions, rngFor(`mobile-demo|${app.spec.key}|calibrate`));
  for (const s of sessions) {
    materialize(s);
    finalize(app.spec, s);
  }
  pickFullSessions(sessions);
  return { sessions, pins };
}

// ------------------------------------------------------------------ Datadog SDK events

const HANDLED: Record<AppKey, { type: string; message: string; source: 'network' | 'source' }[]> = {
  ios: [
    { type: 'NSURLErrorDomain - -1001', message: 'The request timed out.', source: 'network' },
    { type: 'NSURLErrorDomain - -1009', message: 'The Internet connection appears to be offline.', source: 'network' },
    { type: 'DecodingError', message: 'keyNotFound(CodingKeys(stringValue: "sku", intValue: nil)): No value associated with key "sku".', source: 'source' },
  ],
  android: [
    { type: 'java.net.SocketTimeoutException', message: 'timeout', source: 'network' },
    { type: 'java.net.UnknownHostException', message: 'Unable to resolve host "api.acme.shop": No address associated with hostname', source: 'network' },
    { type: 'com.squareup.moshi.JsonDataException', message: 'Required value "sku" missing at $.items[3]', source: 'source' },
  ],
  rewards: [
    { type: 'TypeError', message: 'Network request failed', source: 'network' },
    { type: 'AbortError', message: 'Aborted', source: 'network' },
    { type: 'Error', message: 'Request failed with status code 503', source: 'network' },
  ],
};

/** The attributes every event of a session shares, as the Datadog mobile SDKs send them. */
function baseEvent(app: AppRt, s: SessionPlan, type: string, ts: number, view: ViewPlan, extra: Json): Json {
  const { spec } = app;
  const p = s.profile;
  return {
    type,
    date: ts,
    application: { id: app.id },
    session: { id: s.id, type: 'user' },
    view: { id: view.id, name: view.name, url: view.name },
    source: spec.source,
    service: spec.service,
    env: ENV,
    version: s.release.version,
    build_version: s.release.build,
    ...(spec.key === 'android' ? { build_id: androidBuildId(s.release.build) } : {}),
    os: { name: p.os, version: p.osVersion, version_major: p.osVersion.split('.')[0] },
    device: { type: p.device.type, model: p.device.model, brand: p.device.brand, architecture: p.os === 'iOS' ? 'arm64' : 'arm64-v8a' },
    ...(s.userId ? { usr: { id: s.userId } } : {}),
    connectivity: s.wifi ? { status: 'connected', interfaces: ['wifi'] } : { status: 'connected', interfaces: ['cellular'], cellular: { technology: 'LTE' } },
    _dd: { format_version: 2 },
    ...extra,
  };
}

function crashEvent(app: AppRt, s: SessionPlan): Json {
  const c = s.crash!;
  const r = mulberry32(c.seed);
  const key = c.issue.key;
  const payload =
    app.spec.key === 'ios'
      ? iosCrashError(key, s.release.build, r)
      : app.spec.key === 'android'
        ? androidCrashError(key, r)
        : rnCrashError(key, s.profile.os, s.release.version, r);
  return baseEvent(app, s, 'error', c.ts, s.views[c.view]!, {
    error: { id: c.id, ...payload },
    ...(c.freezeMs ? { freeze: { duration: c.freezeMs * NS } } : {}),
  });
}

/** Everything the SDK sends for one session: app start, taps, requests, handled errors, view updates and the crash. */
function sessionEvents(app: AppRt, s: SessionPlan): Json[] {
  const { spec } = app;
  const r = mulberry32((s.seed ^ 0x27d4eb2f) >>> 0);
  const out: Json[] = [];
  const first = s.views[0]!;
  if (s.startType === 'cold') {
    out.push(baseEvent(app, s, 'action', s.start + 1, first, { action: { id: uuidFrom(r), type: 'application_start', loading_time: s.startMs * NS } }));
  } else {
    out.push(
      baseEvent(app, s, 'vital', s.start + 1, first, {
        vital: {
          id: uuidFrom(r),
          type: 'app_launch',
          name: 'time_to_initial_display',
          app_launch_metric: 'ttid',
          duration: s.startMs * NS,
          startup_type: 'warm_start',
          is_prewarmed: false,
        },
      }),
    );
  }
  s.views.forEach((v, vi) => {
    const m = v.m!;
    const screen = spec.screens.find((x) => x.name === v.name)!;
    const crash = s.crash && s.crash.view === vi ? s.crash : null;
    const lo = crash ? Math.max(v.start, crash.ts - 10 * MIN) : v.start;
    const hi = crash ? crash.ts - 50 : v.end;
    const at = () => Math.round(hi > lo ? uniform(r, lo, hi) : lo);
    for (let k = 0; k < m.actions; k++) {
      out.push(baseEvent(app, s, 'action', at(), v, { action: { id: uuidFrom(r), type: 'tap', target: { name: pick(r, screen.taps) } } }));
    }
    for (let k = 0; k < m.resources; k++) {
      const api = pick(r, screen.api);
      const post = api.startsWith('POST ');
      out.push(
        baseEvent(app, s, 'resource', at(), v, {
          resource: {
            id: uuidFrom(r),
            type: spec.platform === 'react-native' ? 'fetch' : 'native',
            method: post ? 'POST' : 'GET',
            url: API + (post ? api.slice(5) : api),
            status_code: 200,
            duration: Math.round(lognormal(r, 180, 0.5) * NS),
            size: randInt(r, 800, 48_000),
          },
        }),
      );
    }
    for (const e of s.errors.filter((x) => x.view === vi)) {
      const h = HANDLED[spec.key][e.kind]!;
      out.push(baseEvent(app, s, 'error', e.ts, v, { error: { id: e.id, source: h.source, message: h.message, type: h.type, is_crash: false, source_type: spec.source } }));
    }
    const spent = Math.max(0, v.end - v.start);
    const slow = Array.from({ length: Math.min(200, m.slow) }, () => ({
      start: Math.round(uniform(r, 0, spent) * NS),
      duration: Math.round(uniform(r, 17, 120) * NS),
    })).sort((a, b) => a.start - b.start);
    out.push(
      baseEvent(app, s, 'view', v.start, v, {
        view: {
          id: v.id,
          name: v.name,
          url: v.name,
          time_spent: spent * NS,
          loading_time: m.load * NS,
          is_active: false,
          action: { count: m.actions + (vi === 0 && s.startType === 'cold' ? 1 : 0) },
          resource: { count: m.resources },
          error: { count: m.errors },
          crash: { count: m.crashes },
          long_task: { count: m.frozen + Math.round(m.slow / 8) },
          frozen_frame: { count: m.frozen },
          slow_frames: slow,
          refresh_rate_average: m.refreshAvg,
          refresh_rate_min: m.refreshMin,
          cpu_ticks_per_second: m.cpu,
          memory_average: m.memAvg,
          memory_max: m.memMax,
        },
        _dd: { format_version: 2, document_version: m.docVersion },
      }),
    );
  });
  if (s.crash) out.push(crashEvent(app, s));
  return out.sort((a, b) => (a.date as number) - (b.date as number));
}

// ------------------------------------------------------------------ logs (crash breadcrumbs)

const STORY_LOGS: Partial<Record<IssueKey, { at: number; status: LogInput['status']; message: string }[]>> = {
  I1: [
    { at: -38_000, status: 'warn', message: 'ProductImageCache: memory warning, purging 212 images (61.3 MB)' },
    { at: -900, status: 'debug', message: 'ProductImageCache: cache miss for sku-48213/hero@3x.jpg, decoding on demand' },
  ],
  I2: [
    { at: -4_000, status: 'info', message: 'Applying promo code WINTER26' },
    { at: -600, status: 'warn', message: 'PromoCodeValidator: WINTER26 validated without a discount type' },
  ],
  I3: [{ at: -2_500, status: 'info', message: 'CardFormView: card brand changed from visa to amex, re-laying out the security code field' }],
  I4: [{ at: -3_000, status: 'warn', message: 'OrderHistoryStore: loading 1,284 orders from disk cache (18.4 MB) on the main thread' }],
  I5: [
    { at: -20_000, status: 'info', message: 'HomeFeed: decoding 18 hero images at full resolution' },
    { at: -6_000, status: 'warn', message: 'Received a critical memory pressure warning (1.62 GB resident)' },
  ],
  A1: [{ at: -1_200, status: 'error', message: 'OrderRepository: order ORD-88412 has no shipping address' }],
  A2: [{ at: -1_500, status: 'warn', message: 'PriceFormatter: currency=null for cart line sku-48213, formatting with the default locale' }],
  A4: [{ at: -4_200, status: 'warn', message: 'SettingsStore: SharedPreferences.commit() called on the main thread (14 keys)' }],
  R1: [{ at: -1_800, status: 'warn', message: 'Offer has no tier: offerId=OF-2291 partner=null' }],
  R2: [{ at: -2_000, status: 'info', message: 'OfferDetail: rendering partner disclaimer' }],
};

function storyLogs(app: AppRt, s: SessionPlan): LogInput[] {
  const c = s.crash;
  const lines = c ? STORY_LOGS[c.issue.key] : undefined;
  if (!c || !lines) return [];
  const view = s.views[c.view]!;
  return lines.map((l) => ({
    timestamp: Math.max(s.start, c.ts + l.at),
    status: l.status,
    message: l.message,
    service: app.spec.service,
    source: app.spec.source,
    env: ENV,
    attributes: {
      session_id: s.id,
      application_id: app.id,
      view: { name: view.name },
      version: s.release.version,
      ...(s.userId ? { usr: { id: s.userId } } : {}),
    },
    tags: { env: ENV, version: s.release.version, platform: s.profile.os === 'iOS' ? 'ios' : 'android' },
  }));
}

// ------------------------------------------------------------------ bulk history

type Columns = [string, string][];

const SESSION_COLUMNS: Columns = [
  ['app_id', 'uuid'],
  ['id', 'text'],
  ['started_at', 'timestamptz'],
  ['last_seen_at', 'timestamptz'],
  ['env', 'text'],
  ['version', 'text'],
  ['build_version', 'text'],
  ['os', 'text'],
  ['os_version', 'text'],
  ['device_model', 'text'],
  ['device_brand', 'text'],
  ['device_type', 'text'],
  ['country', 'text'],
  ['user_id', 'text'],
  ['error_count', 'int'],
  ['view_count', 'int'],
];
const VIEW_COLUMNS: Columns = [
  ['app_id', 'uuid'],
  ['view_id', 'text'],
  ['session_id', 'text'],
  ['ts', 'timestamptz'],
  ['name', 'text'],
  ['version', 'text'],
  ['os', 'text'],
  ['os_version', 'text'],
  ['device_model', 'text'],
  ['device_type', 'text'],
  ['country', 'text'],
  ['document_version', 'int'],
  ['time_spent_ms', 'float8'],
  ['loading_time_ms', 'float8'],
  ['frozen_frames', 'int'],
  ['slow_frames', 'int'],
  ['refresh_rate_avg', 'float8'],
  ['refresh_rate_min', 'float8'],
  ['cpu_ticks_per_sec', 'float8'],
  ['memory_avg', 'float8'],
  ['memory_max', 'float8'],
  ['crash_count', 'int'],
  ['error_count', 'int'],
];
const START_COLUMNS: Columns = [
  ['app_id', 'uuid'],
  ['session_id', 'text'],
  ['ts', 'timestamptz'],
  ['start_type', 'text'],
  ['duration_ms', 'float8'],
  ['version', 'text'],
  ['os', 'text'],
  ['os_version', 'text'],
  ['device_model', 'text'],
  ['country', 'text'],
];
const RELEASE_COLUMNS: Columns = [
  ['app_id', 'uuid'],
  ['version', 'text'],
  ['first_seen_at', 'timestamptz'],
  ['last_seen_at', 'timestamptz'],
  ['builds', 'jsonb'],
];

/** Inserts rows in chunks through one typed `jsonb_to_recordset` statement each. */
async function insertRecordset(ctx: Ctx, table: string, columns: Columns, items: Json[]): Promise<void> {
  const names = columns.map(([c]) => c).join(', ');
  const defs = columns.map(([c, t]) => `${c} ${t}`).join(', ');
  for (let i = 0; i < items.length; i += 4000) {
    const chunk = JSON.stringify(items.slice(i, i + 4000));
    await ctx.db.execute(
      sql`insert into ${sql.raw(table)} (${sql.raw(names)}) select ${sql.raw(names)} from jsonb_to_recordset(${chunk}::jsonb) as r(${sql.raw(defs)}) on conflict do nothing`,
    );
  }
}

/** Sessions, views and app starts of every session that is not sent through the intake in full. */
async function insertHistory(ctx: Ctx, app: AppRt, sessions: SessionPlan[]): Promise<void> {
  const sess: Json[] = [];
  const views: Json[] = [];
  const starts: Json[] = [];
  for (const s of sessions) {
    if (s.full) continue;
    const p = s.profile;
    const common = { app_id: app.id, version: s.release.version, os: p.os, os_version: p.osVersion, device_model: p.device.model, country: p.country };
    sess.push({
      ...common,
      id: s.id,
      started_at: iso(s.start),
      last_seen_at: iso(s.end),
      env: ENV,
      build_version: s.release.build,
      device_brand: p.device.brand,
      device_type: p.device.type,
      user_id: s.userId,
      error_count: s.errors.length,
      view_count: s.views.length,
    });
    for (const v of s.views) {
      const m = v.m!;
      views.push({
        ...common,
        view_id: v.id,
        session_id: s.id,
        ts: iso(v.start),
        name: v.name,
        device_type: p.device.type,
        document_version: m.docVersion,
        time_spent_ms: Math.max(0, v.end - v.start),
        loading_time_ms: m.load,
        frozen_frames: m.frozen,
        slow_frames: m.slow,
        refresh_rate_avg: m.refreshAvg,
        refresh_rate_min: m.refreshMin,
        cpu_ticks_per_sec: m.cpu,
        memory_avg: m.memAvg,
        memory_max: m.memMax,
        crash_count: m.crashes,
        error_count: m.errors,
      });
    }
    starts.push({ ...common, session_id: s.id, ts: iso(s.start + 1), start_type: s.startType, duration_ms: s.startMs });
  }
  await insertRecordset(ctx, 'mobile_sessions', SESSION_COLUMNS, sess);
  await insertRecordset(ctx, 'mobile_views', VIEW_COLUMNS, views);
  await insertRecordset(ctx, 'mobile_app_starts', START_COLUMNS, starts);
}

/** Releases with their real first and last sessions, and the deployment change event of each new one. */
async function insertReleases(ctx: Ctx, app: AppRt, sessions: SessionPlan[]): Promise<void> {
  const seen = new Map<string, { first: number; last: number }>();
  for (const s of sessions) {
    const r = seen.get(s.release.version);
    if (!r) seen.set(s.release.version, { first: s.start, last: s.end });
    else {
      r.first = Math.min(r.first, s.start);
      r.last = Math.max(r.last, s.end);
    }
  }
  const items: Json[] = [];
  const changes: ChangeEventInput[] = [];
  for (const rel of app.spec.releases) {
    const r = seen.get(rel.version);
    if (!r) continue;
    items.push({ app_id: app.id, version: rel.version, first_seen_at: iso(r.first), last_seen_at: iso(r.last), builds: [rel.build] });
    if (rel.at === -Infinity) continue;
    changes.push({
      timestamp: r.first,
      kind: 'deployment',
      title: `${app.name} ${rel.version} released`,
      text: `First session on version ${rel.version} (build ${rel.build}) of the ${app.spec.platform} app.`,
      service: app.spec.service,
      env: ENV,
      version: rel.version,
      tags: { app: app.name, platform: app.spec.platform },
      source: 'mobile',
      url: `/mobile/${app.id}/releases`,
      alertType: 'info',
      dedupKey: `mobile:${app.id}:${rel.version}`,
    });
  }
  await insertRecordset(ctx, 'mobile_releases', RELEASE_COLUMNS, items);
  if (changes.length) await recordChangeEvents(ctx, changes);
}

// ------------------------------------------------------------------ symbols

type SymbolMeta = Parameters<typeof storeSymbols>[2];

/**
 * dSYMs for every iOS build except AcmePayments on 4.12.1 (the missing dSYM), an R8 mapping per
 * Android build and a source map per Rewards version and bundle, uploaded two hours before each
 * release (as CI would).
 */
async function uploadSymbols(ctx: Ctx, app: AppRt, userId: string | null): Promise<number> {
  const { spec, anchor } = app;
  const uploads: { data: Buffer; meta: SymbolMeta; at: number }[] = [];
  for (const rel of spec.releases) {
    const at = (rel.at === -Infinity ? anchor - 16 * DAY : anchor + rel.at) - 2 * HOUR;
    const common = { service: spec.service, version: rel.version, build: rel.build, userId };
    if (spec.key === 'ios') {
      uploads.push({ data: dsym('AcmeShop', rel.build), meta: { ...common, kind: 'macho', platform: 'ios', name: 'AcmeShop.app.dSYM', source: 'datadog-ci' }, at });
      if (rel.build !== '2350') {
        uploads.push({
          data: dsym('AcmePayments', rel.build),
          meta: { ...common, kind: 'macho', platform: 'ios', name: 'AcmePayments.framework.dSYM', source: 'datadog-ci' },
          at,
        });
      }
    } else if (spec.key === 'android') {
      uploads.push({
        data: Buffer.from(r8Mapping(rel.build)),
        meta: { ...common, kind: 'r8', platform: 'android', debugId: androidBuildId(rel.build), name: 'mapping.txt', source: 'api' },
        at,
      });
    } else {
      for (const os of ['iOS', 'Android'] as const) {
        uploads.push({
          data: Buffer.from(rnSourceMap(os, rel.version)),
          meta: { ...common, kind: 'sourcemap', platform: os === 'iOS' ? 'ios' : 'android', name: bundleName(os), source: 'datadog-ci' },
          at,
        });
      }
    }
  }
  let files = 0;
  for (const u of uploads) {
    const outcome = await storeSymbols(ctx, u.data, u.meta, { waitMs: 0 });
    for (const f of outcome.files) {
      await ctx.db.execute(sql`update mobile_symbol_files set uploaded_at = ${iso(u.at)}::timestamptz where id = ${f.id}`);
      files++;
    }
  }
  return files;
}

// ------------------------------------------------------------------ the timeline

interface Tally {
  accepted: number;
  rejected: number;
  dropped: number;
  errors: string[];
}

const STATUS_CHANGES: { pin: string; at: number; change: Parameters<typeof setIssueStatus>[3] }[] = [
  { pin: 'A2-resolved', at: -8 * DAY, change: { status: 'resolved', resolvedInVersion: '4.12.0' } },
  { pin: 'A3-ignored', at: -6 * DAY, change: { status: 'ignored' } },
  { pin: 'I2-resolved', at: -2 * DAY, change: { status: 'resolved', resolvedInVersion: '4.12.1' } },
];

type Op =
  | { ts: number; kind: 'crash'; s: SessionPlan }
  | { ts: number; kind: 'full'; s: SessionPlan }
  | { ts: number; kind: 'status'; s: SessionPlan; change: Parameters<typeof setIssueStatus>[3] };

/**
 * Sends crashes through the intake in time order, so issues are created, grouped, regressed and
 * symbolicated by the real pipeline; issue status changes happen at their point in the story.
 */
async function replay(ctx: Ctx, app: AppRt, sessions: SessionPlan[], pins: Map<string, SessionPlan>, tally: Tally): Promise<void> {
  const { spec } = app;
  const ops: Op[] = [];
  for (const s of sessions) {
    if (s.full) ops.push({ ts: s.crash ? s.crash.ts : s.end, kind: 'full', s });
    else if (s.crash) ops.push({ ts: s.crash.ts, kind: 'crash', s });
  }
  for (const st of STATUS_CHANGES) {
    const s = pins.get(st.pin);
    if (s?.crash) ops.push({ ts: app.anchor + st.at, kind: 'status', s, change: st.change });
  }
  ops.sort((a, b) => a.ts - b.ts);
  const count = (res: Awaited<ReturnType<typeof ingestDatadogRum>>) => {
    tally.accepted += res.accepted;
    tally.rejected += res.rejected;
    tally.dropped += res.dropped;
    for (const e of res.errors ?? []) if (tally.errors.length < 5) tally.errors.push(`${app.name}: ${e}`);
  };
  let batch: SessionPlan[] = [];
  const flush = async () => {
    if (!batch.length) return;
    const maxTs = Math.max(...batch.map((s) => s.crash!.ts));
    const events = batch.map((s) => crashEvent(app, s));
    batch = [];
    count(await ingestDatadogRum(ctx, events, { auth: app.auth, source: spec.source, now: Math.min(Date.now(), maxTs + DAY + 60_000) }));
  };
  for (const op of ops) {
    if (op.kind === 'crash') {
      if (batch.length >= 500 || (batch.length && op.ts - batch[0]!.crash!.ts > 5 * DAY)) await flush();
      batch.push(op.s);
      continue;
    }
    await flush();
    if (op.kind === 'full') {
      const s = op.s;
      count(await ingestDatadogRum(ctx, sessionEvents(app, s), { auth: app.auth, source: spec.source, country: s.profile.country, now: Math.min(Date.now(), s.end + 60_000) }));
      continue;
    }
    const [row] = rows<{ issue_id: string | null }>(
      await ctx.db.execute(sql`select issue_id from mobile_crashes where app_id = ${app.id}::uuid and event_id = ${op.s.crash!.id} limit 1`),
    );
    if (row?.issue_id) await setIssueStatus(ctx, app.id, row.issue_id, op.change, new Date(op.ts));
    else tally.errors.push(`${app.name}: no issue for the ${op.change.status} story crash`);
  }
  await flush();
}

// ------------------------------------------------------------------ monitors

const MONITORS: { app: AppKey; input: Json }[] = [
  {
    app: 'ios',
    input: { name: 'Crash-free sessions below 99% (iOS)', kind: 'crash_free_sessions', threshold: 99, versionScope: 'each', minSessions: 100, windowMinutes: 1440, severity: 'critical' },
  },
  {
    app: 'android',
    input: { name: 'Crash-free sessions below 99% (Android)', kind: 'crash_free_sessions', threshold: 99, versionScope: 'each', minSessions: 100, windowMinutes: 1440, severity: 'critical' },
  },
  {
    app: 'android',
    input: { name: 'ANR rate above 0.47%', kind: 'anr_rate', threshold: 0.47, versionScope: 'all', minSessions: 100, windowMinutes: 1440, severity: 'high' },
  },
  {
    app: 'ios',
    input: { name: 'Cold start p90 above 4 s', kind: 'app_start_p90', threshold: 4000, versionScope: 'all', minSessions: 50, windowMinutes: 1440, severity: 'warning' },
  },
  { app: 'rewards', input: { name: 'New crash issue in Rewards', kind: 'new_issue', threshold: 1, versionScope: 'all', windowMinutes: 60, severity: 'high' } },
];

// ------------------------------------------------------------------ seeding

export interface MobileDemoOptions {
  /** Owner of the apps, monitors and symbol uploads. */
  userId: string | null;
  /** On-call services the shop apps and the Rewards app page (or notify). */
  serviceIds?: { shop?: string; rewards?: string };
  channelIds?: string[];
  /** Where Opsvorn listens: the live feed posts to `${baseUrl}/api/v2/rum`. */
  baseUrl: string;
  action?: 'page' | 'notify';
  log?: (message: string) => void;
  /** The demo's "now" (defaults to the current time). */
  now?: number;
}

async function freeName(ctx: Ctx, name: string): Promise<string> {
  const taken = new Set(rows<{ name: string }>(await ctx.db.execute(sql`select name from rum_apps`)).map((r) => r.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; ; i++) if (!taken.has(`${name} (${i})`.toLowerCase())) return `${name} (${i})`;
}

async function createApp(ctx: Ctx, spec: AppSpec, opts: MobileDemoOptions, anchor: number): Promise<AppRt> {
  const name = await freeName(ctx, spec.name);
  const serviceId = spec.key === 'rewards' ? opts.serviceIds?.rewards : opts.serviceIds?.shop;
  const input = zMobileAppInput.parse({ name, service: spec.service, env: ENV, platform: spec.platform, bundleId: spec.bundleId, ...(serviceId ? { serviceId } : {}) });
  const created = await createMobileApp(ctx, input, opts.userId);
  const resolved = await getMobileAppRows(ctx, created.id);
  if (!resolved) throw new Error(`mobile demo: app ${created.id} was not stored`);
  return { spec, id: created.id, name, clientToken: created.clientToken, auth: { mode: 'token', app: resolved }, anchor, profiles: new Map() };
}

/** Seeds the three demo apps with 14 days of history, symbols, issues and monitors; `start()` keeps sessions arriving. */
export async function seedMobileDemo(ctx: Ctx, opts: MobileDemoOptions): Promise<DemoPillar> {
  const log = opts.log ?? ((message: string) => ctx.log.warn(message));
  const anchor = opts.now ?? Date.now();
  const apps: AppRt[] = [];
  for (const spec of APPS) apps.push(await createApp(ctx, spec, opts, anchor));
  const tally: Tally = { accepted: 0, rejected: 0, dropped: 0, errors: [] };
  for (const app of apps) {
    const { sessions, pins } = planApp(app);
    await uploadSymbols(ctx, app, opts.userId);
    await insertReleases(ctx, app, sessions);
    await insertHistory(ctx, app, sessions);
    await replay(ctx, app, sessions, pins, tally);
    const logs = sessions.filter((s) => s.full && s.crash && s.crash.ts >= anchor - 6 * DAY).flatMap((s) => storyLogs(app, s));
    if (logs.length) await writeLogs(ctx, logs);
    const last = Math.max(...sessions.map((s) => s.end));
    await ctx.db.execute(sql`update rum_apps set last_event_at = greatest(last_event_at, ${iso(last)}::timestamptz) where id = ${app.id}::uuid`);
  }
  const ids = sql.join(
    apps.map((a) => sql`${a.id}::uuid`),
    sql`, `,
  );
  await ctx.db.execute(
    sql`update mobile_crashes c set country = s.country from mobile_sessions s
        where c.app_id in (${ids}) and c.app_id = s.app_id and c.session_id = s.id and c.country is null`,
  );
  if (tally.rejected || tally.dropped || tally.errors.length) {
    log(`mobile demo: ${tally.rejected} rejected and ${tally.dropped} dropped of ${tally.accepted + tally.rejected + tally.dropped} events${tally.errors.length ? ` (${tally.errors.join('; ')})` : ''}`);
  }

  const alerting: string[] = [];
  for (const def of MONITORS) {
    const app = apps.find((a) => a.spec.key === def.app)!;
    const serviceId = (def.app === 'rewards' ? opts.serviceIds?.rewards : opts.serviceIds?.shop) ?? null;
    try {
      const input = zMobileMonitorInput.parse({ ...def.input, action: opts.action ?? 'page', serviceId, channelIds: opts.channelIds ?? [] });
      const monitor = await createMobileMonitor(ctx, app.id, input, opts.userId);
      const result = await evaluateMobileMonitorById(ctx, app.id, monitor.id, Date.now());
      if (result.triggered.length) alerting.push(`${monitor.name} (${result.triggered.join(', ')})`);
    } catch (err) {
      log(`mobile demo: monitor "${String(def.input.name)}" failed: ${errorMessage(err)}`);
    }
  }

  const [n] = rows<{ sessions: number; crashes: number; issues: number }>(
    await ctx.db.execute(sql`select
        (select count(*)::int from mobile_sessions where app_id in (${ids})) as sessions,
        (select count(*)::int from mobile_crashes where app_id in (${ids})) as crashes,
        (select count(*)::int from mobile_issues where app_id in (${ids})) as issues`),
  );
  const fmt = (v: number | undefined) => (v ?? 0).toLocaleString('en-US');
  const feed = liveFeed(apps, opts.baseUrl, log);
  return {
    lines: [
      `${'Mobile:'.padEnd(14)}Acme Shop iOS + Android, Acme Rewards (React Native): 14 days of sessions, crashes and symbols (/mobile)`,
      `${' '.repeat(14)}${fmt(n?.sessions)} sessions, ${fmt(n?.crashes)} crashes in ${fmt(n?.issues)} issues; alerting: ${alerting.length ? alerting.join('; ') : 'none'}`,
    ],
    start: feed.start,
    stop: feed.stop,
  };
}

export const seed: DemoSeed = (kit) =>
  seedMobileDemo(kit.ctx, {
    userId: kit.story.people.ada.id,
    serviceIds: { shop: kit.story.services.checkout, rewards: kit.story.services.payments },
    channelIds: [kit.story.opsChannelId],
    baseUrl: kit.baseUrl,
    action: 'notify',
    log: (message) => kit.log(message),
  });

// ------------------------------------------------------------------ live feed

/** A new session every 20 seconds (round robin over the apps), posted to the intake like an SDK would. */
function liveFeed(apps: AppRt[], baseUrl: string, log: (message: string) => void): { start: () => void; stop: () => Promise<void> } {
  const url = baseUrl.replace(/\/+$/, '').replace('://localhost', '://127.0.0.1');
  const r = mulberry32(Date.now() >>> 0);
  let timer: NodeJS.Timeout | null = null;
  let inflight: Promise<void> | null = null;
  let started = false;
  let stopped = false;
  let warned = false;
  let tick = 0;
  const send = async () => {
    const app = apps[tick++ % apps.length]!;
    const now = Date.now();
    const s = buildSession(app, seedOf(r), now - Math.round(uniform(r, 1, 12) * MIN), now - 5_000);
    if (!s) return;
    const iss = ISSUES.filter((i) => i.app === app.spec.key).find((i) => r() < i.rate(s));
    if (iss) s.crash = newCrash(iss);
    materialize(s);
    finalize(app.spec, s);
    const body = sessionEvents(app, s)
      .map((e) => JSON.stringify(e))
      .join('\n');
    const res = await fetch(`${url}/api/v2/rum?ddsource=${app.spec.source}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=UTF-8', 'DD-API-KEY': app.clientToken, 'x-country-code': s.profile.country },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  };
  const loop = () => {
    timer = null;
    if (stopped) return;
    inflight = send()
      .catch((err: unknown) => {
        if (warned) return;
        warned = true;
        log(`mobile demo: the live feed could not post to ${url}/api/v2/rum: ${errorMessage(err)}`);
      })
      .finally(() => {
        inflight = null;
        if (stopped) return;
        timer = setTimeout(loop, 20_000);
        timer.unref();
      });
  };
  return {
    start: () => {
      if (started || stopped) return;
      started = true;
      timer = setTimeout(loop, 3_000);
      timer.unref();
    },
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await inflight;
    },
  };
}
