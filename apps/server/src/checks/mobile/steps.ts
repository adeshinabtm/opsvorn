// What each step of a mobile app test does on the device.
import { performance } from 'node:perf_hooks';
import { waitText } from '../../lib/util';
import {
  ANDROID_KEYS,
  describeMobileLocator,
  IOS_CHARACTERS,
  IOS_KEYS,
  SWIPE_DIRECTIONS,
  type MobileKey,
  type MobileLocator,
  type MobileLocatorStrategy,
  type MobilePlatform,
  type MobileStep,
  type SwipeDirection,
} from '../../shared/mobiletest';
import type { LocatorMatch, SyntheticStepResult } from '../../shared/types';
import { strict, type ApiRunState } from '../api';
import { screenTexts } from './screen';
import { WebDriverError, type Rect, type WebDriver } from './webdriver';

const POLL_MS = 400;
/** One swipe of `scroll_to` covers a bit more than half the screen, so nothing is skipped. */
const SCROLL_SHARE = 0.55;
const MAX_SCROLLS = 40;
const MAX_COUNTED = 100;

export interface StepContext {
  driver: WebDriver;
  platform: MobilePlatform;
  state: ApiRunState;
  /** Package name or bundle id of the app under test, when known. */
  appId: string | null;
  signal?: AbortSignal;
  deadline: number;
  timeoutMs: number;
}

interface Query {
  strategy: MobileLocatorStrategy;
  using: string;
  value: string;
}

const javaString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
const quoteRegex = (s: string) => `\\Q${s.replace(/\\E/g, '\\E\\\\E\\Q')}\\E`;
const predicateString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** The requests that look for an element, best match first. */
export function locatorQueries(l: MobileLocator, platform: MobilePlatform): Query[] {
  const out: Query[] = [];
  const android = platform === 'android';
  if (l.accessibilityId?.trim()) out.push({ strategy: 'accessibilityId', using: 'accessibility id', value: l.accessibilityId });
  if (l.id?.trim()) out.push({ strategy: 'id', using: 'id', value: l.id });
  if (l.text?.trim()) {
    const text = l.text;
    if (android) {
      const ui = (method: string, value: string) => out.push({ strategy: 'text', using: '-android uiautomator', value: `new UiSelector().${method}(${javaString(value)})` });
      if (l.exact) {
        ui('text', text);
        ui('description', text);
      } else {
        for (const pattern of [`(?is)${quoteRegex(text)}`, `(?is).*${quoteRegex(text)}.*`]) {
          ui('textMatches', pattern);
          ui('descriptionMatches', pattern);
        }
      }
    } else {
      const predicate = (operator: string) => {
        const value = predicateString(text);
        out.push({ strategy: 'text', using: '-ios predicate string', value: `(label ${operator} ${value} OR value ${operator} ${value} OR name ${operator} ${value}) AND visible == 1` });
      };
      if (l.exact) predicate('==');
      else for (const operator of ['==[c]', 'CONTAINS[c]']) predicate(operator);
    }
  }
  if (l.query?.trim()) {
    out.push({ strategy: 'query', using: android ? '-android uiautomator' : l.query.trim().startsWith('**/') ? '-ios class chain' : '-ios predicate string', value: l.query });
  }
  if (l.xpath?.trim()) out.push({ strategy: 'xpath', using: 'xpath', value: l.xpath });
  return out;
}

export const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new WebDriverError('Cancelled', 'cancelled'));
    const stop = () => {
      clearTimeout(timer);
      reject(new WebDriverError('Cancelled', 'cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });

/** An element that vanished between two requests counts as not found: the next look finds the new one. */
const gone = (err: unknown) => err instanceof WebDriverError && (err.code === 'stale element reference' || err.code === 'no such element');

/** Repeats `attempt` until it returns something or the step's time is up. */
async function until<T>(ctx: StepContext, attempt: () => Promise<T | undefined>, failure: () => string): Promise<T> {
  for (;;) {
    try {
      const value = await attempt();
      if (value !== undefined) return value;
    } catch (err) {
      if (!gone(err)) throw err;
    }
    if (performance.now() + POLL_MS >= ctx.deadline) throw new Error(failure());
    await pause(POLL_MS, ctx.signal);
  }
}

interface Found {
  id: string;
  match: LocatorMatch;
}

/** The first visible element a locator finds right now, or what stood in the way. */
async function look(ctx: StepContext, locator: MobileLocator): Promise<Found | 'hidden' | undefined> {
  const queries = locatorQueries(locator, ctx.platform);
  const tried: MobileLocatorStrategy[] = [];
  let hidden = false;
  for (const q of queries) {
    if (!tried.includes(q.strategy)) tried.push(q.strategy);
    const ids = await ctx.driver.find(q.using, q.value);
    for (const id of ids.slice(0, 10)) {
      if (!(await ctx.driver.displayed(id))) {
        hidden = true;
        continue;
      }
      const fallback = tried.length > 1;
      // iOS lists a button and the text inside it, so two matches of a text are the usual case there.
      const several = ids.length > (q.strategy === 'text' && ctx.platform === 'ios' ? 2 : 1);
      const reason = fallback ? `Found by its ${LOCATOR_WORDS[q.strategy]} only` : several ? `${ids.length} elements match; the first one was used` : undefined;
      return {
        id,
        match: { strategy: q.strategy, value: q.strategy === 'text' ? locator.text! : q.value, fragile: Boolean(reason), ...(reason ? { reason } : {}), tried },
      };
    }
  }
  return hidden ? 'hidden' : undefined;
}

const LOCATOR_WORDS: Record<MobileLocatorStrategy, string> = { accessibilityId: 'accessibility id', id: 'id', text: 'text', query: 'query', xpath: 'XPath' };

/** Locators with their variables filled in. */
function resolved(ctx: StepContext, locator: MobileLocator | undefined): MobileLocator {
  if (!locator) throw new Error('This step names no element');
  return Object.fromEntries(Object.entries(locator).map(([k, v]) => [k, typeof v === 'string' ? strict(ctx.state, v, 'the element') : v])) as MobileLocator;
}

const what = (locator: MobileLocator) => describeMobileLocator(locator) || 'The element';

/** Waits for the step's element and does something with it, again if it was replaced meanwhile. */
async function withElement<T>(ctx: StepContext, step: MobileStep, result: SyntheticStepResult, act: (id: string) => Promise<T>): Promise<T> {
  const locator = resolved(ctx, step.locator);
  let hidden = false;
  return (
    await until(
      ctx,
      async () => {
        const found = await look(ctx, locator);
        hidden = found === 'hidden';
        if (!found || found === 'hidden') return undefined;
        result.locator = found.match;
        return { value: await act(found.id) };
      },
      () => (hidden ? `${what(locator)} is there but not visible after ${waitText(ctx.timeoutMs)}` : `No element matches ${what(locator)} after ${waitText(ctx.timeoutMs)}`),
    )
  ).value;
}

async function textOf(ctx: StepContext, id: string): Promise<string> {
  const text = (await ctx.driver.text(id)) ?? '';
  if (text || ctx.platform === 'ios') return text;
  return (await ctx.driver.attribute(id, 'content-desc').catch(() => null)) ?? '';
}

const OPERATORS: Record<string, { holds: (actual: string, expected: string) => boolean; words: string }> = {
  contains: { holds: (a, e) => a.includes(e), words: 'to contain' },
  equals: { holds: (a, e) => a === e, words: 'to be' },
  not_contains: { holds: (a, e) => !a.includes(e), words: 'not to contain' },
  starts_with: { holds: (a, e) => a.startsWith(e), words: 'to start with' },
  matches: { holds: (a, e) => new RegExp(e).test(a), words: 'to match' },
};
export const TEXT_OPERATORS = Object.keys(OPERATORS);
const COUNTS: Record<string, { holds: (actual: number, expected: number) => boolean; words: string }> = {
  eq: { holds: (a, e) => a === e, words: 'exactly' },
  gte: { holds: (a, e) => a >= e, words: 'at least' },
  lte: { holds: (a, e) => a <= e, words: 'at most' },
  gt: { holds: (a, e) => a > e, words: 'more than' },
  lt: { holds: (a, e) => a < e, words: 'fewer than' },
};
export const COUNT_OPERATORS = Object.keys(COUNTS);

const short = (s: string) => (s.length > 200 ? `${s.slice(0, 200)}…` : s);

/** Waits until the element's text (or attribute) passes the comparison. */
async function compareElement(ctx: StepContext, step: MobileStep, result: SyntheticStepResult, read: (id: string) => Promise<string>, label: string) {
  const locator = resolved(ctx, step.locator);
  const expected = strict(ctx.state, step.value ?? '', 'the expected text');
  const op = OPERATORS[step.operator ?? 'contains'] ?? OPERATORS.contains!;
  let actual: string | null = null;
  await until(
    ctx,
    async () => {
      const found = await look(ctx, locator);
      if (!found || found === 'hidden') return undefined;
      result.locator = found.match;
      actual = await read(found.id);
      return op.holds(actual, expected) || undefined;
    },
    () => (actual === null ? `No element matches ${what(locator)} after ${waitText(ctx.timeoutMs)}` : `${label} ${what(locator)} is "${short(actual)}", expected it ${op.words} "${short(expected)}"`),
  );
}

/** The way a finger goes across an area. */
export function swipePath(area: Rect, finger: SwipeDirection, share: number): [{ x: number; y: number }, { x: number; y: number }] {
  const cx = area.x + area.width / 2;
  const cy = area.y + area.height / 2;
  const dx = (area.width * share) / 2;
  const dy = (area.height * share) / 2;
  switch (finger) {
    case 'up':
      return [{ x: cx, y: cy + dy }, { x: cx, y: cy - dy }];
    case 'down':
      return [{ x: cx, y: cy - dy }, { x: cx, y: cy + dy }];
    case 'left':
      return [{ x: cx + dx, y: cy }, { x: cx - dx, y: cy }];
    case 'right':
      return [{ x: cx - dx, y: cy }, { x: cx + dx, y: cy }];
  }
}

const OPPOSITE: Record<SwipeDirection, SwipeDirection> = { up: 'down', down: 'up', left: 'right', right: 'left' };

/** The argument naming an app differs between the two drivers. */
export const appArgument = (platform: MobilePlatform, appId: string) => (platform === 'android' ? { appId } : { bundleId: appId });

async function currentApp(ctx: StepContext): Promise<string> {
  if (ctx.appId) return ctx.appId;
  const app = ctx.platform === 'android' ? await ctx.driver.mobile<string>('getCurrentPackage') : (await ctx.driver.mobile<{ bundleId?: string }>('activeAppInfo'))?.bundleId;
  if (!app) throw new Error('Enter the app id (package name or bundle id) of the app to restart');
  return app;
}

/** Runs one step; throws with the reason when it fails. `http` steps are run by the caller. */
export async function runStep(ctx: StepContext, step: MobileStep, result: SyntheticStepResult): Promise<void> {
  const { driver, platform } = ctx;
  const value = (label: string) => strict(ctx.state, step.value ?? '', label);
  switch (step.action) {
    case 'tap':
      return void (await withElement(ctx, step, result, (id) => driver.click(id)));
    case 'double_tap':
    case 'long_press':
      return void (await withElement(ctx, step, result, async (id) => {
        const r = await driver.rect(id);
        const center = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        return step.action === 'double_tap' ? driver.touch([center], 2) : driver.touch([{ ...center, hold: 1000 }]);
      }));
    case 'type': {
      const text = value('the text');
      if (step.locator) return void (await withElement(ctx, step, result, (id) => driver.type(id, text)));
      return void (await driver.type(await driver.active(), text));
    }
    case 'clear':
      return void (await withElement(ctx, step, result, (id) => driver.clear(id)));
    case 'press_key': {
      const key = value('the key') as MobileKey;
      if (platform === 'android') {
        if (!(key in ANDROID_KEYS)) throw new Error(`Android devices have no ${key.replace(/_/g, ' ')} key`);
        return void (await driver.mobile('pressKey', { keycode: ANDROID_KEYS[key] }));
      }
      if (key in IOS_KEYS) return void (await driver.mobile('pressButton', { name: IOS_KEYS[key as keyof typeof IOS_KEYS] }));
      const character = IOS_CHARACTERS[key];
      if (!character) throw new Error(`iOS devices have no ${key.replace(/_/g, ' ')} key`);
      return void (await driver.type(await driver.active(), character));
    }
    case 'hide_keyboard':
      if (!(await driver.mobile<boolean>('isKeyboardShown'))) return;
      return void (await driver.mobile('hideKeyboard'));
    case 'back':
      return void (await driver.post('/back'));
    case 'swipe': {
      const finger = (step.value ? value('the direction') : 'up') as SwipeDirection;
      if (!(SWIPE_DIRECTIONS as readonly string[]).includes(finger)) throw new Error('Use up, down, left or right');
      const swipe = async (area: Rect) => {
        const [from, to] = swipePath(area, finger, 0.6);
        await driver.touch([from, { ...to, ms: 250 }]);
      };
      if (step.locator) return void (await withElement(ctx, step, result, async (id) => swipe(await driver.rect(id))));
      return void (await swipe(await driver.window()));
    }
    case 'scroll_to': {
      const locator = resolved(ctx, step.locator);
      const area = await driver.window();
      const direction = (step.value ? value('the direction') : 'down') as SwipeDirection;
      if (!(SWIPE_DIRECTIONS as readonly string[]).includes(direction)) throw new Error('Use up, down, left or right');
      const [from, to] = swipePath(area, OPPOSITE[direction], SCROLL_SHARE);
      let before = '';
      for (let i = 0; ; i++) {
        const found = await look(ctx, locator).catch((err) => {
          if (gone(err)) return undefined;
          throw err;
        });
        if (found && found !== 'hidden') {
          result.locator = found.match;
          return;
        }
        const now = await driver.source();
        if (now === before || i >= MAX_SCROLLS) throw new Error(`Scrolled to the end without finding ${what(locator)}`);
        if (performance.now() >= ctx.deadline) throw new Error(`${what(locator)} did not come into view within ${waitText(ctx.timeoutMs)}`);
        before = now;
        await driver.touch([from, { ...to, ms: 500, hold: 150 }]);
        await pause(200, ctx.signal);
      }
    }
    case 'open_link': {
      const url = value('the link');
      result.url = url;
      try {
        await driver.mobile('deepLink', { url, ...(ctx.appId ? (platform === 'android' ? { package: ctx.appId } : { bundleId: ctx.appId }) : {}) });
      } catch (err) {
        if (err instanceof WebDriverError && ['cancelled', 'timeout', 'unreachable', 'invalid session id'].includes(err.code)) throw err;
        await driver.post('/url', { url });
      }
      return;
    }
    case 'background': {
      const seconds = step.value ? Number(value('the seconds')) : 5;
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 60) throw new Error('Use more than 0 and at most 60 seconds');
      return void (await driver.mobile('backgroundApp', { seconds }, seconds * 1000 + 60_000));
    }
    case 'restart_app': {
      const app = appArgument(platform, await currentApp(ctx));
      await driver.mobile('terminateApp', app);
      return void (await driver.mobile('activateApp', app));
    }
    case 'rotate': {
      const orientation = step.value ? value('the orientation') : 'landscape';
      if (orientation !== 'portrait' && orientation !== 'landscape') throw new Error('Use portrait or landscape');
      return void (await driver.post('/orientation', { orientation: orientation.toUpperCase() }));
    }
    case 'alert':
      return void (await until(
        ctx,
        async () => {
          try {
            await driver.post(step.accept === false ? '/alert/dismiss' : '/alert/accept');
            return true;
          } catch (err) {
            if (err instanceof WebDriverError && err.code === 'no such alert') return undefined;
            throw err;
          }
        },
        () => `No system dialog came up within ${waitText(ctx.timeoutMs)}`,
      ));
    case 'wait': {
      const ms = step.value ? Number(value('the milliseconds')) : 1000;
      if (!Number.isFinite(ms) || ms < 0) throw new Error('Enter milliseconds to wait');
      return pause(Math.min(ms, Math.max(0, ctx.deadline - performance.now())), ctx.signal);
    }
    case 'wait_for':
    case 'assert_visible':
      return void (await withElement(ctx, step, result, async () => null));
    case 'assert_absent': {
      const locator = resolved(ctx, step.locator);
      return void (await until(
        ctx,
        async () => {
          const found = await look(ctx, locator).catch((err) => {
            if (gone(err)) return undefined;
            throw err;
          });
          return !found || found === 'hidden' || undefined;
        },
        () => `${what(locator)} is still visible after ${waitText(ctx.timeoutMs)}`,
      ));
    }
    case 'extract': {
      const text = await withElement(ctx, step, result, async (id) => (step.attribute ? ((await driver.attribute(id, step.attribute)) ?? '') : textOf(ctx, id)));
      ctx.state.vars[step.variable!] = text;
      result.extracted = { [step.variable!]: text };
      return;
    }
    case 'assert_text':
      return compareElement(ctx, step, result, (id) => textOf(ctx, id), 'The text of');
    case 'assert_attribute':
      return compareElement(ctx, step, result, async (id) => (await driver.attribute(id, step.attribute!)) ?? '', `${step.attribute} of`);
    case 'assert_count': {
      const locator = resolved(ctx, step.locator);
      const expected = Number(value('the count'));
      if (!Number.isInteger(expected) || expected < 0) throw new Error('Enter a whole number at least 0');
      const op = COUNTS[step.operator ?? 'eq'] ?? COUNTS.eq!;
      let count = 0;
      return void (await until(
        ctx,
        async () => {
          count = 0;
          for (const q of locatorQueries(locator, platform)) {
            for (const id of (await driver.find(q.using, q.value)).slice(0, MAX_COUNTED)) if (await driver.displayed(id)) count++;
            if (count) break;
          }
          return op.holds(count, expected) || undefined;
        },
        () => `${count} visible ${count === 1 ? 'element matches' : 'elements match'} ${what(locator)}, expected ${op.words} ${expected}`,
      ));
    }
    case 'assert_screen_contains':
    case 'assert_screen_not_contains': {
      const text = value('the text');
      const wanted = step.action === 'assert_screen_contains';
      return void (await until(
        ctx,
        async () => screenTexts(await driver.source()).some((t) => t.includes(text)) === wanted || undefined,
        () => (wanted ? `The screen doesn't show "${short(text)}"` : `The screen still shows "${short(text)}"`) + ` after ${waitText(ctx.timeoutMs)}`,
      ));
    }
    case 'screenshot':
    case 'http':
      return;
  }
}
