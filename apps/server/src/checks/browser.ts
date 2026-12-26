// Browser tests: a Chromium journey driven step by step in an isolated worker process
// (browser-worker.mjs), so a hung page or a crashed browser never takes the server down. The parent
// owns variables, TOTP codes, `http` steps, subtests, CI overrides and the pass/fail rules; the worker
// drives the page and reports per-step screenshots, a network waterfall, console messages, Web Vitals
// and the APM spans of the first-party requests it tagged with a traceparent.
import { fork, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { browserStartError, stderrDetail } from '../lib/browser-error';
import { browserNetwork, explainBrowserError, outboundGuarded, programEnv, reachableProxy } from '../lib/outbound-guard';
import { interpolate } from '../lib/template';
import {
  DEVICES,
  RESULT_ARTIFACT,
  describeBrowserStep,
  type BrowserConfig,
  type BrowserEmulation,
  type BrowserLocator,
  type BrowserStep,
  type CheckOutcome,
  type ConsoleEntry,
  type DeviceId,
  type DeviceRunResult,
  type LocatorMatch,
  type NetworkEntry,
  type PageVitals,
  type SyntheticDetails,
  type SyntheticSpan,
  type SyntheticStepResult,
  type TestOverrides,
  type WebVitals,
} from '../shared/types';
import { resolveEnv, type SyntheticsEnv } from '../telemetry/synthetics/env';
import { applyUrlOverrides, createApiState, maskWith, runRequestStep, scheduledIds, strict, type ApiRunState, type SyntheticIds } from './api';
import { imageExt } from './mobile/screen';
import { checkVisual } from './visual';
import { timeoutText } from '../lib/util';

const workerPath = fileURLToPath(new URL('./browser-worker.mjs', import.meta.url));

const MAX_SUBTEST_DEPTH = 2;
/** `assert_visual`: share of the pixels that may change when the step sets no threshold. */
const DEFAULT_VISUAL_THRESHOLD = 0.01;
const MAX_SPANS = 200;
// A script is a program with the worker's own access to files and the network, unlike steps, which only drive the page.
export const SCRIPT_REFUSED = 'Scripts run on a private location, in your own network. Choose one for this test, or describe the test with steps.';

const NAV_ACTIONS = new Set(['goto', 'go_back', 'go_forward', 'reload', 'wait_for_url', 'wait_for_network_idle', 'assert_download']);
const DEFAULT_STEP_TIMEOUT_MS = 10_000;
const DEFAULT_NAV_TIMEOUT_MS = 30_000;
/** How long past a call's own timeout the worker may take to answer before it is killed. */
const CALL_GRACE_MS = 15_000;
/** Scheduled runs keep the step screenshots of every failure and of one passing run per hour. */
const KEEP_PASSING_SHOTS_EVERY_MS = 3_600_000;

export type BrowserOverrides = Pick<TestOverrides, 'startUrl' | 'startUrlSubstitution' | 'variables' | 'headers' | 'cookies' | 'devices'>;

export interface BrowserStepEvent {
  device: DeviceId | null;
  deviceIndex: number;
  index: number;
  total: number;
  result: SyntheticStepResult;
  /** JPEG (base64, at most about 300 KB) taken after the step. */
  screenshot?: string;
  /** `assert_visual`: the PNG screenshot compared and the highlighted difference (base64). */
  visual?: VisualImages;
}

export interface VisualImages {
  current: string;
  diff?: string;
}

export interface BrowserRunOptions {
  timeoutMs: number;
  browserPath?: string;
  signal?: AbortSignal;
  env?: SyntheticsEnv;
  overrides?: BrowserOverrides;
  synthetics?: SyntheticIds;
  /** Called after each step, with its screenshot (live progress of on-demand and CI runs). */
  onStep?: (event: BrowserStepEvent) => void;
  /** Keep the step screenshots and return them (scheduled runs store them at the end). */
  collectScreenshots?: boolean;
}

export interface BrowserOutcome extends CheckOutcome {
  details: SyntheticDetails;
  artifactBase64?: string;
}

export interface BrowserRunResult {
  outcome: BrowserOutcome;
  /** Step screenshots by `deviceIndex/stepIndex` (with `collectScreenshots`). */
  screenshots: Map<string, string>;
  /** `assert_visual` images by `deviceIndex/stepIndex` (with `collectScreenshots`). */
  visuals: Map<string, VisualImages>;
  /** The screenshot that is also the outcome's artifact. */
  artifactKey?: string;
}

// ------------------------------------------------------------------ worker process

interface StepReply {
  result: SyntheticStepResult;
  screenshot?: string;
  extracted?: Record<string, string>;
  visualPng?: string;
}

interface ScriptReply {
  steps: SyntheticStepResult[];
  screenshots: Array<string | undefined>;
  error?: { message: string; stepName?: string; reported: boolean };
  finalShot?: string;
}

interface CloseReply {
  network: NetworkEntry[];
  networkDropped: number;
  console: ConsoleEntry[];
  consoleErrors: string[];
  failedRequests: string[];
  pages: PageVitals[];
  rumSessionId: string | null;
  spans: SyntheticSpan[];
  url?: string;
  userAgent: string;
}

class WorkerGone extends Error {}

/** One browser worker process; calls are answered in order. */
class WorkerClient {
  private readonly child: ChildProcess;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private stderr = '';
  exited = false;
  private exitReason = '';

  constructor() {
    this.child = fork(workerPath, [], { env: programEnv(), execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
    this.child.stderr?.on('data', (d: Buffer) => {
      if (this.stderr.length < 4000) this.stderr += d.toString();
    });
    this.child.on('message', (msg: { type?: string; id?: number; ok?: boolean; value?: unknown; error?: string }) => {
      if (msg?.type !== 'reply' || typeof msg.id !== 'number') return;
      const call = this.pending.get(msg.id);
      if (!call) return;
      this.pending.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.ok) call.resolve(msg.value);
      else call.reject(new Error(msg.error || 'Browser error'));
    });
    this.child.on('error', (err) => this.gone(`Browser worker error: ${err.message}`));
    this.child.on('exit', (code, signal) => {
      const detail = stderrDetail(this.stderr);
      this.gone(`The browser worker exited (${signal ?? code})${detail ? `: ${detail}` : ''}`);
    });
  }

  private gone(reason: string) {
    if (this.exited) return;
    this.exited = true;
    this.exitReason = reason;
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(new WorkerGone(reason));
      this.pending.delete(id);
    }
  }

  call<T>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    if (this.exited) return Promise.reject(new WorkerGone(this.exitReason || 'The browser worker is not running'));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A worker that misses its own timeout is stuck: kill it.
        this.kill();
        reject(new WorkerGone(`The browser stopped responding (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.child.send({ type: 'call', id, method, params }, (err) => {
        if (!err) return;
        const call = this.pending.get(id);
        if (!call) return;
        this.pending.delete(id);
        clearTimeout(call.timer);
        reject(new WorkerGone(`Could not reach the browser worker: ${err.message}`));
      });
    });
  }

  kill() {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
  }

  /** Asks the worker to close the browser and exit; kills it if it takes longer than 5 seconds. */
  async shutdown() {
    if (this.exited) return;
    const exited = new Promise<void>((resolve) => this.child.once('exit', () => resolve()));
    try {
      this.child.send({ type: 'exit' });
    } catch {
      this.kill();
    }
    const timer = setTimeout(() => this.kill(), 5000);
    await exited;
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ steps

interface PlannedStep {
  step: BrowserStep;
  /** Index of the step in its own test's steps. */
  index: number;
  subtest?: string;
  /** Id of the subtest the step came from. */
  ownerId?: string;
  /** The step cannot run (missing subtest…). */
  error?: string;
  /** The final URL of the first navigation, worked out before the browser opens. */
  url?: string;
}

/** Flattens subtests into the step list (their variables apply unless the test sets them). */
function planSteps(steps: BrowserStep[], state: ApiRunState, depth = 0, owner?: { name: string; id: string }): PlannedStep[] {
  const out: PlannedStep[] = [];
  const at = (index: number) => ({ index, ...(owner ? { subtest: owner.name, ownerId: owner.id } : {}) });
  steps.forEach((step, index) => {
    if (step.action !== 'subtest') {
      out.push({ step, ...at(index) });
      return;
    }
    const sub = step.testId ? state.env.tests[step.testId] : undefined;
    if (!sub || sub.type !== 'browser') out.push({ step, ...at(index), error: `Subtest ${step.testId ?? ''} was not found (it must be a browser test)` });
    else if (depth >= MAX_SUBTEST_DEPTH) out.push({ step, ...at(index), error: `Subtests can nest at most ${MAX_SUBTEST_DEPTH} levels` });
    else {
      const config = sub.config as BrowserConfig;
      if (config.script) {
        out.push({ step, ...at(index), error: `Subtest ${sub.name} is a scripted test: only step-based tests can be used as subtests` });
        return;
      }
      for (const [k, v] of Object.entries(config.variables ?? {})) if (!(k in state.vars)) state.vars[k] = interpolate(String(v), state.vars, state.fns);
      out.push(...planSteps(config.steps ?? [], state, depth + 1, { name: sub.name, id: sub.id }));
    }
  });
  return out;
}

const ABSOLUTE_URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** URL of a navigation after CI overrides: a start URL with a path replaces the first navigation entirely. */
function navigationUrl(raw: string, state: ApiRunState): string {
  if (!ABSOLUTE_URL_RE.test(raw)) return raw;
  const start = state.overrides?.startUrl;
  if (start && !state.firstOrigin) {
    const s = new URL(start);
    if (s.pathname !== '/' || s.search) {
      state.firstOrigin = new URL(raw).origin;
      return s.toString();
    }
  }
  return applyUrlOverrides(raw, state);
}

function mapStrings<T extends object>(value: T, fn: (s: string) => string): T {
  const out = { ...value } as Record<string, unknown>;
  for (const [k, v] of Object.entries(out)) if (typeof v === 'string') out[k] = fn(v);
  return out as T;
}

/** Resolves the variables of one step just before it runs (values extracted earlier are known by then). */
function prepareStep(item: PlannedStep, state: ApiRunState): BrowserStep {
  const soft = (t: string) => interpolate(t, state.vars, state.fns);
  const { request: _request, ...step } = item.step;
  const out: BrowserStep = { ...step };
  if (step.action === 'goto') {
    out.value = item.url ?? navigationUrl(strict(state, (step.value || step.selector || '').trim(), 'the URL'), state);
    if (/^(file|chrome|devtools|view-source|filesystem):/i.test(out.value)) throw new Error('Browser tests open web pages: enter an http:// or https:// address');
    delete out.selector;
  } else {
    if (out.value !== undefined) out.value = soft(out.value);
    if (out.selector !== undefined) out.selector = soft(out.selector);
  }
  if (out.attribute) out.attribute = soft(out.attribute);
  if (out.locator) out.locator = mapStrings<BrowserLocator>(out.locator, soft);
  if (out.target) out.target = mapStrings(out.target, soft);
  return out;
}

function stepTimeout(step: BrowserStep, remainingMs: number): number {
  const wanted = step.timeoutMs ?? (NAV_ACTIONS.has(step.action) ? DEFAULT_NAV_TIMEOUT_MS : DEFAULT_STEP_TIMEOUT_MS);
  return Math.max(1000, Math.min(Math.max(wanted, 1000), 300_000, remainingMs));
}

function shotMode(config: BrowserConfig): 'all' | 'failure' | 'none' {
  if (config.screenshot === 'never') return 'none';
  return config.stepScreenshots === false ? 'failure' : 'all';
}

/** Emulation with variables resolved (credentials, headers and cookies often come from secrets). */
function prepareEmulation(em: BrowserEmulation | undefined, state: ApiRunState): BrowserEmulation {
  const soft = (t: string) => interpolate(t, state.vars, state.fns);
  const out: BrowserEmulation = { ...(em ?? {}) };
  if (out.httpCredentials) out.httpCredentials = mapStrings(out.httpCredentials, soft);
  if (out.proxy) out.proxy = mapStrings(out.proxy, soft);
  if (out.blockedUrls) out.blockedUrls = out.blockedUrls.map(soft);
  if (out.apmHosts) out.apmHosts = out.apmHosts.map(soft).map((h) => h.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, ''));
  delete out.headers;
  delete out.cookies;
  return out;
}

function parseCookieHeader(header: string | undefined): Array<{ name: string; value: string }> {
  if (!header) return [];
  return header
    .split(';')
    .map((part) => {
      const i = part.indexOf('=');
      return i > 0 ? { name: part.slice(0, i).trim(), value: part.slice(i + 1).trim() } : null;
    })
    .filter((c): c is { name: string; value: string } => !!c?.name);
}

const pickVitals = (p: PageVitals | undefined): WebVitals | undefined => {
  if (!p) return undefined;
  const { ttfb, fcp, lcp, cls, domContentLoaded, load } = p;
  return { ttfb, fcp, lcp, cls, domContentLoaded, load };
};

const deviceLabel = (d: DeviceId | null) => (d ? DEVICES[d].label.replace(/\s*\(.*\)$/, '') : 'Browser');

// ------------------------------------------------------------------ running

interface DeviceRun {
  device: DeviceId | null;
  deviceIndex: number;
  steps: SyntheticStepResult[];
  failed?: SyntheticStepResult;
  closed: CloseReply | null;
  durationMs: number;
  state: ApiRunState;
  shots: Map<number, string>;
  visuals: Map<number, VisualImages>;
}

interface RunShared {
  config: BrowserConfig;
  opts: BrowserRunOptions;
  traceId: string;
  deadline: number;
  shots: 'all' | 'failure' | 'none';
  worker: WorkerClient | null;
  launched: boolean;
  launchError?: string;
  cancelled: boolean;
}

async function ensureWorker(run: RunShared): Promise<WorkerClient> {
  if (run.worker && !run.worker.exited && run.launched) return run.worker;
  if (run.launchError) throw new Error(run.launchError);
  run.worker?.kill();
  const worker = new WorkerClient();
  run.worker = worker;
  run.launched = false;
  const remaining = Math.max(1000, run.deadline - performance.now());
  try {
    await worker.call('launch', { executablePath: run.opts.browserPath, ...(await browserNetwork()), timeoutMs: Math.min(remaining, 60_000) }, Math.min(remaining, 60_000) + CALL_GRACE_MS);
    run.launched = true;
    return worker;
  } catch (err) {
    worker.kill();
    run.launchError = browserStartError(err);
    throw new Error(run.launchError);
  }
}

async function runDevice(run: RunShared, device: DeviceId | null, deviceIndex: number): Promise<DeviceRun> {
  const { config, opts } = run;
  const started = performance.now();
  const state = createApiState({
    timeoutMs: Math.max(0, run.deadline - started),
    signal: opts.signal,
    env: opts.env,
    overrides: opts.overrides,
    synthetics: opts.synthetics,
    testVariables: config.variables,
    traceId: run.traceId,
  });
  state.deadline = run.deadline;
  state.timeoutMs = opts.timeoutMs;
  const out: DeviceRun = { device, deviceIndex, steps: [], closed: null, durationMs: 0, state, shots: new Map(), visuals: new Map() };
  const items: PlannedStep[] = config.script ? [] : planSteps(config.steps ?? [], state);
  const total = config.script ? 0 : items.length;
  const base = (item: { step: BrowserStep; subtest?: string }): SyntheticStepResult => ({
    name: item.step.name?.trim() || describeBrowserStep(item.step),
    kind: item.step.action,
    status: 'failed',
    durationMs: 0,
    ...(item.subtest ? { subtest: item.subtest } : {}),
    ...(device ? { device } : {}),
  });
  const push = (result: SyntheticStepResult, screenshot?: string, visual?: VisualImages) => {
    const index = out.steps.length;
    if (result.error) result.error = explainBrowserError(result.error);
    out.steps.push(result);
    if (screenshot) out.shots.set(index, screenshot);
    if (visual) out.visuals.set(index, visual);
    opts.onStep?.({ device, deviceIndex, index, total: total || out.steps.length, result, screenshot, ...(visual ? { visual } : {}) });
  };
  const outOfTime = timeoutText(opts.timeoutMs);

  // The first navigation decides the first-party host (trace headers) and where domain-less cookies go.
  const first = items.find((i) => i.step.action === 'goto' && !i.error);
  if (first) {
    try {
      first.url = navigationUrl(strict(state, (first.step.value || first.step.selector || '').trim(), 'the URL'), state);
    } catch {
      // Reported when the step runs.
    }
  }

  let worker: WorkerClient | null = null;
  let openError: string | undefined;
  try {
    if (config.script && outboundGuarded()) throw new Error(SCRIPT_REFUSED);
    worker = await ensureWorker(run);
    const soft = (t: string) => interpolate(t, state.vars, state.fns);
    const em = config.emulation;
    const headers = mapStrings({ ...(em?.headers ?? {}), ...(opts.overrides?.headers ?? {}) }, soft);
    const cookies = [...(em?.cookies ?? []), ...parseCookieHeader(opts.overrides?.cookies)].map((c) => mapStrings(c, soft));
    const emulation = prepareEmulation(em, state);
    if (emulation.proxy) emulation.proxy = await reachableProxy(emulation.proxy);
    const remaining = Math.max(1000, run.deadline - performance.now());
    await worker.call(
      'open',
      {
        device: device ? DEVICES[device] : null,
        viewport: config.viewport,
        emulation,
        synthetics: { testId: opts.synthetics?.testId, resultId: opts.synthetics?.resultId, location: opts.synthetics?.location },
        traceId: run.traceId,
        startUrl: first?.url && ABSOLUTE_URL_RE.test(first.url) ? first.url : undefined,
        headers,
        cookies,
        runStart: Date.now(),
      },
      Math.min(remaining, 30_000) + CALL_GRACE_MS,
    );
  } catch (err) {
    openError = (err as Error).message;
  }

  if (openError || !worker) {
    const result: SyntheticStepResult = { name: 'Open the browser', kind: 'launch', status: 'failed', durationMs: Math.round(performance.now() - started), error: openError ?? 'The browser is not running', ...(device ? { device } : {}) };
    out.failed = result;
    push(result);
    for (const item of items) out.steps.push({ ...base(item), status: 'skipped' });
    out.durationMs = Math.round(performance.now() - started);
    return out;
  }

  if (config.script) {
    const remaining = Math.max(1000, run.deadline - performance.now());
    let reply: ScriptReply | null = null;
    try {
      reply = await worker.call<ScriptReply>('script', { code: config.script, vars: state.vars, shots: run.shots, timeoutMs: remaining, timeoutMessage: outOfTime }, remaining + CALL_GRACE_MS);
    } catch (err) {
      const result: SyntheticStepResult = { name: 'Script', kind: 'script', status: 'failed', durationMs: Math.round(performance.now() - started), error: run.cancelled ? 'Cancelled' : (err as Error).message, ...(device ? { device } : {}) };
      out.failed = result;
      push(result);
    }
    if (reply) {
      reply.steps.forEach((s, i) => {
        const result: SyntheticStepResult = { ...s, ...(device ? { device } : {}) };
        if (result.status === 'failed') out.failed ??= result;
        push(result, reply!.screenshots[i] ?? undefined);
      });
      if (reply.error && !reply.error.reported) {
        const result: SyntheticStepResult = { name: 'Script', kind: 'script', status: 'failed', durationMs: Math.round(performance.now() - started), error: reply.error.message, ...(device ? { device } : {}) };
        out.failed ??= result;
        push(result, reply.finalShot);
      }
    }
  } else {
    let stop = false;
    for (const item of items) {
      const result = base(item);
      if (stop) {
        push({ ...result, status: 'skipped' });
        continue;
      }
      let screenshot: string | undefined;
      let visual: VisualImages | undefined;
      const now = performance.now();
      if (run.cancelled || opts.signal?.aborted) result.error = 'Cancelled';
      else if (now >= run.deadline) result.error = outOfTime;
      else if (item.error) result.error = item.error;
      else if (item.step.action === 'http') {
        if (!item.step.request?.url) result.error = 'This HTTP step has no request';
        else {
          const r = await runRequestStep({ ...item.step.request, name: result.name }, state);
          Object.assign(result, r, { name: result.name, kind: 'http' });
        }
      } else {
        const stepStarted = performance.now();
        try {
          const prepared = prepareStep(item, state);
          const timeoutMs = stepTimeout(item.step, run.deadline - stepStarted);
          const reply = await worker.call<StepReply>('step', { index: out.steps.length, name: result.name, step: prepared, timeoutMs, shots: run.shots }, timeoutMs + CALL_GRACE_MS);
          Object.assign(result, reply.result, { name: result.name });
          screenshot = reply.screenshot;
          for (const [k, v] of Object.entries(reply.extracted ?? {})) {
            state.vars[k] = v;
            result.extracted = { ...(result.extracted ?? {}), [k]: v };
          }
          if (reply.visualPng) {
            const compared = visualResult(item, device, reply.visualPng, state.env);
            Object.assign(result, compared.patch);
            visual = { current: reply.visualPng, ...(compared.diff ? { diff: compared.diff } : {}) };
          }
          if (result.status === 'failed' && performance.now() >= run.deadline) result.error = `${outOfTime}: ${result.error ?? ''}`.replace(/: $/, '');
        } catch (err) {
          result.status = 'failed';
          result.durationMs = Math.round(performance.now() - stepStarted);
          result.error = run.cancelled || opts.signal?.aborted ? 'Cancelled' : (err as Error).message;
        }
      }
      if (result.error && result.status !== 'failed') result.status = 'failed';
      if (result.status === 'failed') {
        if (item.step.critical === false) result.allowedFailure = true;
        else {
          out.failed ??= result;
          if (!item.step.continueOnFailure) stop = true;
        }
        if (worker.exited) stop = true;
      }
      push(result, screenshot, visual);
    }
  }

  if (!worker.exited) {
    try {
      out.closed = await worker.call<CloseReply>('close', {}, 20_000);
    } catch {
      out.closed = null;
    }
  }
  out.durationMs = Math.round(performance.now() - started);
  return out;
}

/**
 * Compares an `assert_visual` screenshot with the step's baseline for this device. Without one the
 * step passes, and the run page offers the screenshot as the baseline.
 */
function visualResult(item: PlannedStep, device: DeviceId | null, png: string, env: SyntheticsEnv): { patch: Partial<SyntheticStepResult>; diff?: string } {
  const threshold = item.step.threshold ?? DEFAULT_VISUAL_THRESHOLD;
  const key = device ?? '';
  const where = { step: item.index, ...(item.ownerId ? { testId: item.ownerId } : {}), device: key };
  const id = item.step.baselines?.[key];
  const baseline = id ? env.baselines?.[id] : undefined;
  if (!id || !baseline) {
    const output = id ? 'The baseline no longer exists: accept this screenshot as the new baseline' : 'No baseline yet: accept this screenshot as the baseline';
    return { patch: { visual: { ratio: 0, threshold, newBaseline: true, ...where }, output } };
  }
  try {
    const check = checkVisual(baseline.png, png, threshold);
    return {
      patch: { visual: { baseline: id, ratio: check.ratio, threshold, ...where }, ...(check.passed ? { output: check.message } : { status: 'failed', error: check.message }) },
      ...(check.diffPng ? { diff: check.diffPng } : {}),
    };
  } catch (err) {
    return { patch: { visual: { baseline: id, ratio: 1, threshold, ...where }, status: 'failed', error: `Could not compare with the baseline: ${(err as Error).message}` } };
  }
}

function maskRun(run: DeviceRun) {
  const mask = maskWith(run.state);
  for (const s of run.steps) {
    if (s.error) s.error = mask(s.error);
    if (s.url) s.url = mask(s.url);
    if (s.output) s.output = mask(s.output);
    if (s.locator) s.locator = { ...s.locator, value: mask(s.locator.value) } as LocatorMatch;
    if (s.extracted) s.extracted = Object.fromEntries(Object.entries(s.extracted).map(([k, v]) => [k, mask(v)]));
  }
  const c = run.closed;
  if (!c) return;
  for (const n of c.network) {
    if (n.failure) n.failure = explainBrowserError(n.failure, n.url);
    n.url = mask(n.url);
  }
  for (const e of c.console) e.text = mask(explainBrowserError(e.text));
  c.consoleErrors = c.consoleErrors.map((e) => mask(explainBrowserError(e)));
  c.failedRequests = c.failedRequests.map((f) => mask(explainBrowserError(f)));
  for (const p of c.pages) p.url = mask(p.url);
  for (const s of c.spans) {
    if (s.error) s.error = explainBrowserError(s.error, s.url);
    if (s.url) s.url = mask(s.url);
  }
  if (c.url) c.url = mask(c.url);
}

/** Runs a browser test on each of its devices. Never throws. */
export async function runBrowserTest(config: BrowserConfig, opts: BrowserRunOptions): Promise<BrowserRunResult> {
  const startedAt = Date.now();
  const t0 = performance.now();
  const run: RunShared = {
    config,
    opts,
    traceId: crypto.randomBytes(16).toString('hex'),
    deadline: t0 + opts.timeoutMs,
    shots: shotMode(config),
    worker: null,
    launched: false,
    cancelled: false,
  };
  const devices: Array<DeviceId | null> = opts.overrides?.devices?.length ? opts.overrides.devices : config.devices?.length ? config.devices : [null];
  const onAbort = () => {
    run.cancelled = true;
    run.worker?.kill();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  // Last resort: a worker that outlives the run (plus a grace period) is killed.
  const hardStop = setTimeout(() => run.worker?.kill(), opts.timeoutMs + 10_000);
  const runs: DeviceRun[] = [];
  try {
    for (let i = 0; i < devices.length; i++) {
      if (run.cancelled) break;
      runs.push(await runDevice(run, devices[i]!, i));
    }
  } finally {
    clearTimeout(hardStop);
    opts.signal?.removeEventListener('abort', onAbort);
    await run.worker?.shutdown().catch(() => undefined);
  }
  runs.forEach(maskRun);

  const multi = devices.length > 1;
  const failedRuns = runs.filter((r) => r.failed);
  const reported = failedRuns[0] ?? runs[0];
  const latencyMs = Date.now() - startedAt;
  const shots = new Map<string, string>();
  const visuals = new Map<string, VisualImages>();
  if (opts.collectScreenshots) {
    for (const r of runs) for (const [i, b64] of r.shots) shots.set(`${r.deviceIndex}/${i}`, b64);
    for (const r of runs) for (const [i, v] of r.visuals) visuals.set(`${r.deviceIndex}/${i}`, v);
  }

  // The outcome's artifact: the failure screenshot, or the last one when the test asks for always.
  let artifactKey: string | undefined;
  let artifactBase64: string | undefined;
  if (reported && config.screenshot !== 'never') {
    const failedIndex = reported.failed ? reported.steps.indexOf(reported.failed) : -1;
    const index = failedIndex >= 0 && reported.shots.has(failedIndex) ? failedIndex : config.screenshot === 'always' || reported.failed ? Math.max(...reported.shots.keys(), -1) : -1;
    if (index >= 0) {
      artifactBase64 = reported.shots.get(index);
      artifactKey = `${reported.deviceIndex}/${index}`;
      if (opts.collectScreenshots) reported.steps[index]!.screenshot = RESULT_ARTIFACT;
    }
  }

  const spans = runs
    .flatMap((r) => [...(r.closed?.spans ?? [])])
    .concat(runs[0]?.state.spans ?? [])
    .concat(runs.slice(1).flatMap((r) => r.state.spans))
    .filter((s, i, all) => all.findIndex((x) => x.spanId === s.spanId) === i)
    .sort((a, b) => a.startUs - b.startUs)
    .slice(0, MAX_SPANS);
  const closed = reported?.closed;
  const stepsOf = (r: DeviceRun) => r.steps;
  const allowed = runs.reduce((n, r) => n + r.steps.filter((s) => s.allowedFailure).length, 0);
  const passed = reported ? reported.steps.filter((s) => s.status === 'passed').length : 0;
  const prefix = (r: DeviceRun) => (multi ? `[${deviceLabel(r.device)}] ` : '');
  const failedStep = reported?.failed;
  const message = !reported
    ? run.cancelled
      ? 'Cancelled'
      : 'The test did not run'
    : failedStep
      ? `${prefix(reported)}${failedStep.kind === 'launch' || (failedStep.kind === 'script' && failedStep.name === 'Script') ? '' : `Step "${failedStep.name}" failed: `}${failedStep.error ?? 'failed'}`
      : `${passed} step(s) passed in ${latencyMs}ms${multi ? ` on ${runs.length} devices` : ''}${allowed ? ` (${allowed} non-critical step${allowed === 1 ? '' : 's'} failed)` : ''}`;

  const extracted: Record<string, string> = {};
  for (const s of reported?.steps ?? []) Object.assign(extracted, s.extracted ?? {});
  const tagDevice = <T extends { device?: DeviceId }>(r: DeviceRun, list: T[]): T[] => (multi && r.device ? list.map((x) => ({ ...x, device: r.device! })) : list);

  const details: SyntheticDetails = {
    steps: reported ? stepsOf(reported) : [],
    network: runs.flatMap((r) => tagDevice(r, r.closed?.network ?? [])),
    console: reported?.closed?.console ?? [],
    pages: closed?.pages ?? [],
    vitals: pickVitals(closed?.pages.at(-1)),
    consoleErrors: closed?.consoleErrors ?? [],
    failedRequests: closed?.failedRequests ?? [],
    url: closed?.url,
    synthetics: { ...(opts.synthetics ?? {}), ...(closed?.userAgent ? { userAgent: closed.userAgent } : {}) },
    fragileSteps: reported ? reported.steps.filter((s) => s.locator?.fragile).length : 0,
    ...(Object.keys(extracted).length ? { variables: extracted } : {}),
    ...(runs.find((r) => r.closed?.rumSessionId) ? { rumSessionId: runs.find((r) => r.closed?.rumSessionId)!.closed!.rumSessionId! } : {}),
    ...(multi
      ? {
          devices: runs.map(
            (r): DeviceRunResult => ({
              device: r.device ?? 'desktop',
              status: r.failed ? 'down' : 'up',
              message: r.failed ? `Step "${r.failed.name}" failed: ${r.failed.error ?? 'failed'}` : `${r.steps.filter((s) => s.status === 'passed').length} step(s) passed`,
              durationMs: r.durationMs,
              steps: r.steps,
              pages: r.closed?.pages ?? [],
            }),
          ),
        }
      : {}),
  };
  if (spans.length) {
    details.trace = {
      spanId: crypto.randomBytes(8).toString('hex'),
      startUs: startedAt * 1000,
      durationUs: Math.round((performance.now() - t0) * 1000),
      ...(failedStep?.error ? { error: failedStep.error } : {}),
      steps: spans,
    };
  }
  const outcome: BrowserRunResult['outcome'] = {
    status: failedRuns.length || !reported ? 'down' : 'up',
    latencyMs,
    message,
    details,
    ...(spans.length ? { traceId: run.traceId } : {}),
    ...(artifactBase64 ? { artifactBase64 } : {}),
  };
  return { outcome, screenshots: shots, visuals, artifactKey };
}

// ------------------------------------------------------------------ scheduled runs (runCheck)

export type ArtifactSaver = (base64: string, ext: 'jpg' | 'png') => Promise<string>;
let artifactSaver: ArtifactSaver | null = null;
const keptAt = new Map<string, number>();

/** Registered by the server so scheduled runs keep their step screenshots (runners upload theirs). */
export function setArtifactSaver(saver: ArtifactSaver | null): void {
  artifactSaver = saver;
}

async function keepScreenshots(result: BrowserRunResult, saver: ArtifactSaver): Promise<void> {
  const details = result.outcome.details;
  const stepLists = details.devices?.length ? details.devices.map((d) => d.steps) : [details.steps ?? []];
  const stepAt = (key: string) => {
    const [d, i] = key.split('/').map(Number) as [number, number];
    return stepLists[d]?.[i];
  };
  for (const [key, b64] of result.screenshots) {
    if (key === result.artifactKey) continue;
    const step = stepAt(key);
    if (step) step.screenshot = await saver(b64, imageExt(b64)).catch(() => undefined);
  }
  for (const [key, v] of result.visuals) {
    const step = stepAt(key);
    if (!step?.visual) continue;
    const current = await saver(v.current, 'png').catch(() => undefined);
    const diff = v.diff ? await saver(v.diff, 'png').catch(() => undefined) : undefined;
    step.visual = { ...step.visual, ...(current ? { current } : {}), ...(diff ? { diff } : {}) };
  }
}

export interface ScheduledRun {
  timeoutMs: number;
  browserPath?: string;
  /** The scheduled monitor and location: first-party requests and RUM sessions are tagged with them. */
  monitorId?: string;
  locationId?: string;
  /** Keeps step screenshots instead of the registered saver (a runner uploads them to the server). */
  saveArtifact?: ArtifactSaver;
}

/** Scheduled and preview runs. Global variables come from the registered provider (or the server, on runners). */
export async function browserCheck(config: BrowserConfig, ctx: ScheduledRun): Promise<BrowserOutcome> {
  const env = await resolveEnv(config);
  const result = await runBrowserTest(config, { timeoutMs: ctx.timeoutMs, browserPath: ctx.browserPath, env, collectScreenshots: true, synthetics: scheduledIds(ctx) });
  await keepRunScreenshots(config, result, ctx.saveArtifact);
  return result.outcome;
}

/** Stores the step screenshots of a scheduled run: of every failure, and of a passing test once in a while. */
export async function keepRunScreenshots(config: { screenshot?: string }, result: BrowserRunResult, saver: ArtifactSaver | null = artifactSaver): Promise<void> {
  if (!saver || !(result.screenshots.size || result.visuals.size)) return;
  const key = crypto.createHash('sha1').update(JSON.stringify(config)).digest('hex');
  const failed = result.outcome.status === 'down';
  // A screenshot that can become the first baseline is always worth keeping.
  const details: SyntheticDetails = result.outcome.details;
  const steps: SyntheticStepResult[] = [...(details.steps ?? []), ...(details.devices ?? []).flatMap((d) => d.steps)];
  const awaitingBaseline = steps.some((s) => s.visual?.newBaseline);
  const now = Date.now();
  if (failed || awaitingBaseline || config.screenshot === 'always' || now - (keptAt.get(key) ?? 0) >= KEEP_PASSING_SHOTS_EVERY_MS) {
    if (!failed) {
      if (keptAt.size > 5000) keptAt.clear();
      keptAt.set(key, now);
    }
    await keepScreenshots(result, saver);
  }
}
