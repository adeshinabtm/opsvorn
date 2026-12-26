// Mobile app tests: installs a build on a device of an Appium server or device cloud and walks through
// it step by step. Used by scheduled checks, "Run now", CI batches and private locations.
import { performance } from 'node:perf_hooks';
import { newTraceparent } from '../lib/crypto';
import { timeoutText } from '../lib/util';
import {
  describeMobileStep,
  mobileDeviceLabel,
  type MobileDevice,
  type MobileRunInfo,
  type MobileStep,
  type MobileTestConfig,
} from '../shared/mobiletest';
import { RESULT_ARTIFACT, type DeviceRunResult, type SyntheticDetails, type SyntheticStepResult, type TestOverrides } from '../shared/types';
import { resolveEnv, type SyntheticsEnv } from '../telemetry/synthetics/env';
import { createApiState, maskWith, runRequestStep, scheduledIds, strict, type ApiRunState, type SyntheticIds } from './api';
import { keepRunScreenshots, type BrowserRunResult, type ScheduledRun } from './browser';
import { keepableScreenshot } from './mobile/screen';
import { appArgument, runStep, type StepContext } from './mobile/steps';
import { WebDriver, WebDriverError } from './mobile/webdriver';

const DEFAULT_STEP_TIMEOUT_MS = 20_000;
/** A server ends a session nobody talks to after this many seconds, so a cut connection frees the device. */
const IDLE_SESSION_SECONDS = 120;
/** Devices of one test run at the same time, up to this many. */
const PARALLEL_DEVICES = 5;

export interface MobileRunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  env?: SyntheticsEnv;
  overrides?: Pick<TestOverrides, 'variables' | 'headers' | 'cookies' | 'startUrl' | 'startUrlSubstitution' | 'app'> & { devices?: MobileDevice[] };
  synthetics?: SyntheticIds;
  /** Called after each step, with its screenshot. Indexes span all devices; `total` includes each launch. */
  onStep?: (event: { deviceIndex: number; index: number; total: number; result: SyntheticStepResult; screenshot?: string }) => void;
  collectScreenshots?: boolean;
}

interface DeviceRun {
  device: MobileDevice | null;
  label: string;
  steps: SyntheticStepResult[];
  shots: Map<number, string>;
  failed?: SyntheticStepResult;
  durationMs: number;
  state: ApiRunState;
  info: MobileRunInfo;
}

const deepMap = (value: unknown, fn: (s: string) => string): unknown =>
  typeof value === 'string'
    ? fn(value)
    : Array.isArray(value)
      ? value.map((v) => deepMap(v, fn))
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepMap(v, fn)]))
        : value;

/** The W3C capabilities of a session. What the test sets itself wins. */
export function sessionCapabilities(config: MobileTestConfig, device: MobileDevice | null, state: ApiRunState, app = config.app): Record<string, unknown> {
  const android = config.platform === 'android';
  const build = app?.trim();
  return {
    platformName: android ? 'Android' : 'iOS',
    'appium:automationName': android ? 'UiAutomator2' : 'XCUITest',
    'appium:newCommandTimeout': IDLE_SESSION_SECONDS,
    ...(device?.name ? { 'appium:deviceName': device.name } : {}),
    ...(device?.version ? { 'appium:platformVersion': device.version } : {}),
    ...(device?.udid ? { 'appium:udid': device.udid } : {}),
    ...(config.appId ? (android ? { 'appium:appPackage': config.appId } : { 'appium:bundleId': config.appId }) : {}),
    ...(build ? { 'appium:app': strict(state, build, 'the app') } : {}),
    ...(build && config.keepData ? { 'appium:noReset': true } : {}),
    ...(deepMap(config.capabilities ?? {}, (s) => strict(state, s, 'the capabilities')) as Record<string, unknown>),
  };
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : undefined);

/** What the server says about the device it picked. */
function deviceInfo(config: MobileTestConfig, device: MobileDevice | null, driver: WebDriver): MobileRunInfo {
  const caps = Object.fromEntries(Object.entries(driver.capabilities).map(([k, v]) => [k.replace(/^appium:/, ''), v]));
  const model = [text(caps.deviceManufacturer), text(caps.deviceModel)].filter(Boolean).join(' ');
  return {
    platform: config.platform,
    device: model || device?.name || text(caps.deviceName),
    version: text(caps.platformVersion) ?? text(caps.sdkVersion) ?? device?.version,
    udid: text(caps.deviceUDID) ?? text(caps.udid) ?? device?.udid,
    appId: config.appId || text(caps.appPackage) || text(caps.bundleId) || text(caps.CFBundleIdentifier),
    session: driver.sessionId ?? undefined,
  };
}

async function startApp(config: MobileTestConfig, driver: WebDriver, info: MobileRunInfo, app: string | undefined): Promise<void> {
  // An app that keeps animating would otherwise hold up every look at the screen for ten seconds.
  if (config.platform === 'android') await driver.post('/appium/settings', { settings: { waitForIdleTimeout: 1000 } }).catch(() => undefined);
  if (app || !config.appId) return;
  const target = appArgument(config.platform, config.appId);
  await driver.mobile('terminateApp', target).catch((err) => {
    if (err instanceof WebDriverError && err.code === 'cancelled') throw err;
  });
  await driver.mobile('activateApp', target);
  info.appId = config.appId;
}

async function runDevice(config: MobileTestConfig, opts: MobileRunOptions, device: MobileDevice | null, deviceIndex: number, deviceCount: number, deadline: number): Promise<DeviceRun> {
  const started = performance.now();
  const state = createApiState({
    timeoutMs: Math.max(0, deadline - started),
    signal: opts.signal,
    env: opts.env,
    overrides: opts.overrides ? { variables: opts.overrides.variables, headers: opts.overrides.headers, cookies: opts.overrides.cookies, startUrl: opts.overrides.startUrl, startUrlSubstitution: opts.overrides.startUrlSubstitution } : undefined,
    synthetics: opts.synthetics,
    testVariables: config.variables,
  });
  state.deadline = deadline;
  state.timeoutMs = opts.timeoutMs;
  const steps = config.steps;
  const label = device ? mobileDeviceLabel(device, config.platform) : 'the device';
  const out: DeviceRun = { device, label, steps: [], shots: new Map(), durationMs: 0, state, info: { platform: config.platform, ...(device?.name ? { device: device.name } : {}) } };
  const mask = maskWith(state);
  const outOfTime = timeoutText(opts.timeoutMs);
  const shots = config.screenshot === 'never' ? 'none' : config.stepScreenshots === false ? 'failure' : 'all';
  const push = (result: SyntheticStepResult, screenshot?: string) => {
    if (deviceCount > 1) result.device = label;
    if (result.error) result.error = mask(result.error);
    if (result.url) result.url = mask(result.url);
    if (result.locator) result.locator = { ...result.locator, value: mask(result.locator.value) };
    if (result.extracted) result.extracted = Object.fromEntries(Object.entries(result.extracted).map(([k, v]) => [k, mask(v)]));
    const index = out.steps.length;
    out.steps.push(result);
    if (screenshot) out.shots.set(index, screenshot);
    if (result.status === 'failed' && !result.allowedFailure) out.failed ??= result;
    opts.onStep?.({ deviceIndex, index: deviceIndex * (steps.length + 1) + index, total: deviceCount * (steps.length + 1), result, screenshot });
  };
  const base = (step: MobileStep): SyntheticStepResult => ({ name: step.name?.trim() || describeMobileStep(step), kind: step.action, status: 'failed', durationMs: 0 });
  const capture = async (driver: WebDriver, failed: boolean): Promise<string | undefined> => {
    if (shots === 'none' || (shots === 'failure' && !failed)) return undefined;
    // Screens that forbid screenshots (payment, passwords) are no reason to fail.
    const png = await driver.screenshot().catch(() => null);
    return png ? keepableScreenshot(png) : undefined;
  };

  let driver: WebDriver | null = null;
  const launch: SyntheticStepResult = { name: `Start the app on ${label}`, kind: 'launch', status: 'passed', durationMs: 0 };
  try {
    const url = strict(state, config.server.url, 'the server');
    if (URL.canParse(url)) {
      const password = new URL(url).password;
      if (password) state.secrets.add(decodeURIComponent(password));
    }
    driver = new WebDriver({ url, username: config.server.username && strict(state, config.server.username, 'the device-cloud user'), password: config.server.password && strict(state, config.server.password, 'the device-cloud access key') }, opts.signal);
    if (config.server.password) state.secrets.add(strict(state, config.server.password, 'the device-cloud access key'));
    const app = opts.overrides?.app || config.app;
    await driver.start(sessionCapabilities(config, device, state, app), Math.max(1000, deadline - performance.now()));
    out.info = deviceInfo(config, device, driver);
    await startApp(config, driver, out.info, app);
  } catch (err) {
    launch.status = 'failed';
    launch.error = err instanceof WebDriverError && err.code === 'timeout' && performance.now() >= deadline ? `${outOfTime}: the device did not start` : (err as Error).message;
  }
  launch.durationMs = Math.round(performance.now() - started);
  push(launch, driver?.sessionId ? await capture(driver, launch.status === 'failed') : undefined);

  let stop = launch.status === 'failed';
  for (const step of steps) {
    const result = base(step);
    if (stop || !driver) {
      push({ ...result, status: 'skipped' });
      continue;
    }
    const stepStarted = performance.now();
    if (opts.signal?.aborted) result.error = 'Cancelled';
    else if (stepStarted >= deadline) result.error = outOfTime;
    else if (step.action === 'http') {
      if (step.request?.url) Object.assign(result, await runRequestStep({ ...step.request, name: result.name }, state), { name: result.name, kind: 'http' });
      else result.error = 'This HTTP step has no request';
    } else {
      const timeoutMs = Math.max(500, Math.min(step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS, deadline - stepStarted));
      const ctx: StepContext = { driver, platform: config.platform, state, appId: out.info.appId ?? null, signal: opts.signal, deadline: stepStarted + timeoutMs, timeoutMs: Math.round(timeoutMs) };
      try {
        await runStep(ctx, step, result);
        result.status = 'passed';
      } catch (err) {
        const e = err as Error;
        result.error = opts.signal?.aborted ? 'Cancelled' : performance.now() >= deadline ? `${outOfTime}: ${e.message}` : e.message;
        if (e instanceof WebDriverError && (e.code === 'invalid session id' || e.code === 'unreachable')) stop = true;
      }
      result.durationMs = Math.round(performance.now() - stepStarted);
    }
    if (result.error) result.status = 'failed';
    if (result.status === 'failed') {
      if (!stop && !opts.signal?.aborted && step.action !== 'http' && out.info.appId && (await appStopped(driver, config, out.info.appId))) {
        result.error = `${result.error}. The app isn't running any more: it crashed or was closed.`;
      }
      if (step.critical === false) result.allowedFailure = true;
      else if (!step.continueOnFailure) stop = true;
    }
    const shoot = !opts.signal?.aborted && driver.sessionId && step.action !== 'http' && step.action !== 'wait';
    push(result, shoot ? await capture(driver, result.status === 'failed') : undefined);
  }

  await driver?.stop().catch(() => undefined);
  out.durationMs = Math.round(performance.now() - started);
  return out;
}

/** Whether the app under test has stopped, as far as the server can tell. */
async function appStopped(driver: WebDriver, config: MobileTestConfig, appId: string): Promise<boolean> {
  try {
    return (await driver.mobile<number>('queryAppState', appArgument(config.platform, appId), 10_000)) <= 1;
  } catch {
    return false;
  }
}

/** Runs a mobile app test on each of its devices. Never throws. */
export async function runMobileTest(config: MobileTestConfig, opts: MobileRunOptions): Promise<BrowserRunResult> {
  const startedAt = Date.now();
  const deadline = performance.now() + opts.timeoutMs;
  const devices: Array<MobileDevice | null> = opts.overrides?.devices?.length ? opts.overrides.devices : config.devices?.length ? config.devices : [null];
  const runs: DeviceRun[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_DEVICES, devices.length) }, async () => {
      while (next < devices.length) {
        const i = next++;
        runs[i] = await runDevice(config, opts, devices[i]!, i, devices.length, deadline);
      }
    }),
  );

  const failedRuns = runs.filter((r) => r.failed);
  const reported = failedRuns[0] ?? runs[0]!;
  const multi = runs.length > 1;
  const latencyMs = Date.now() - startedAt;
  const screenshots = new Map<string, string>();
  if (opts.collectScreenshots) runs.forEach((r, d) => r.shots.forEach((shot, i) => screenshots.set(`${d}/${i}`, shot)));

  let artifactKey: string | undefined;
  let artifactBase64: string | undefined;
  if (config.screenshot !== 'never' && (reported.failed || config.screenshot === 'always')) {
    const failedAt = reported.failed ? reported.steps.indexOf(reported.failed) : -1;
    const index = reported.shots.has(failedAt) ? failedAt : Math.max(-1, ...reported.shots.keys());
    if (index >= 0) {
      artifactBase64 = reported.shots.get(index);
      artifactKey = `${runs.indexOf(reported)}/${index}`;
      if (opts.collectScreenshots) reported.steps[index]!.screenshot = RESULT_ARTIFACT;
    }
  }

  const passed = (r: DeviceRun) => r.steps.filter((s) => s.status === 'passed' && s.kind !== 'launch').length;
  const failure = (r: DeviceRun) => `${r.failed!.kind === 'launch' ? "The app didn't start: " : `Step "${r.failed!.name}" failed: `}${r.failed!.error ?? 'failed'}`;
  const allowed = runs.reduce((n, r) => n + r.steps.filter((s) => s.allowedFailure).length, 0);
  const message = reported.failed
    ? `${multi ? `[${reported.label}] ` : ''}${failure(reported)}`
    : `${passed(reported)} step(s) passed in ${latencyMs}ms${multi ? ` on ${runs.length} devices` : ''}${allowed ? ` (${allowed} non-critical step${allowed === 1 ? '' : 's'} failed)` : ''}`;
  const extracted: Record<string, string> = Object.assign({}, ...reported.steps.map((s) => s.extracted ?? {}));
  const trace = reported.state.spans.length ? {
    spanId: newTraceparent(reported.state.traceId).spanId,
    startUs: reported.state.startUs,
    durationUs: Math.round(reported.durationMs * 1000),
    error: reported.failed?.error,
    steps: reported.state.spans,
  } : undefined;
  const details: SyntheticDetails = {
    steps: multi ? runs.flatMap((r) => r.steps) : reported.steps,
    synthetics: { ...(opts.synthetics ?? {}) },
    fragileSteps: reported.steps.filter((s) => s.locator?.fragile).length,
    mobile: reported.info,
    ...(trace ? { trace } : {}),
    ...(Object.keys(extracted).length ? { variables: extracted } : {}),
    ...(multi
      ? {
          devices: runs.map(
            (r): DeviceRunResult => ({
              device: r.label,
              status: r.failed ? 'down' : 'up',
              message: r.failed ? failure(r) : `${passed(r)} step(s) passed`,
              durationMs: r.durationMs,
              steps: r.steps,
              mobile: r.info,
            }),
          ),
        }
      : {}),
  };
  return {
    outcome: { status: failedRuns.length ? 'down' : 'up', latencyMs, message, details, ...(trace ? { traceId: reported.state.traceId } : {}), ...(artifactBase64 ? { artifactBase64 } : {}) },
    screenshots,
    visuals: new Map(),
    artifactKey,
  };
}

/** Scheduled and preview runs, with the global variables of the registered provider. */
export async function mobileCheck(config: MobileTestConfig, ctx: ScheduledRun): Promise<BrowserRunResult['outcome']> {
  const env = await resolveEnv(config);
  const result = await runMobileTest(config, { timeoutMs: ctx.timeoutMs, env, collectScreenshots: true, synthetics: scheduledIds(ctx) });
  await keepRunScreenshots(config, result, ctx.saveArtifact);
  return result.outcome;
}
