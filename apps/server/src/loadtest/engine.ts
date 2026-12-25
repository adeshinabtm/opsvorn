// The load generator: runs a test's scenarios with k6's executors (closed and open models) in this
// process, records every request into RunStats and reports one TickPoint per second plus periodic
// snapshots. The same engine runs inside the server and on private location runners. Flow tests run
// here; k6 script tests run each VU's JavaScript in a worker thread (k6-host.ts) whose requests come
// back through exchange().
import crypto from 'node:crypto';
import { setMaxListeners } from 'node:events';
import { performance } from 'node:perf_hooks';
import { describeAssertion, evaluateAssertions, jsonQuery, parseStatusRanges } from '../checks/assertions';
import {
  arrivalsBy,
  executorDuration,
  EXECUTOR_META,
  gracefulStopOf,
  hostAllowed,
  MAX_SCRIPT_VUS,
  stageAt,
  targetVusAt,
  formatThresholdValue,
  testDuration,
  totalArrivals,
  type BrowserStep,
  type FlowStep,
  type HttpStep,
  type LoadTestConfig,
  type Scenario,
  type Think,
  type WsStep,
} from '../shared/loadtest';
import type { Assertion } from '../shared/types';
import { CookieJar } from './cookies';
import { DataCursor, parseCsv } from './data';
import { bodyText, flatHeaders, timedRequest, VuAgents, type HttpResult } from './http';
import { compileScript, issueText, type K6Program } from './k6';
import type { ScriptRunner } from './k6-host';
import { evaluateThresholds, RunStats, type SnapshotJson, type StepAgg, type TickPoint } from './stats';
import { compileTemplate, type Template, type TemplateScope } from './template';

export const DEFAULT_USER_AGENT = 'Opsvorn-LoadTest/1.0';
const KEEP_BODY_BYTES = 1024 * 1024;
const ERROR_BODY_BYTES = 2048;

export interface EnginePlan {
  runId: string;
  testName: string;
  location: string;
  /** This location's slice of the run (data partitioning). */
  segment: { index: number; count: number };
  /** Scenarios already split for this location. */
  config: LoadTestConfig;
  secrets: Record<string, string>;
  /** Allowlisted host patterns; every request (and redirect) is checked against them. */
  allow: string[];
  limits: { maxVus: number; maxRps: number };
  /** Auto-abort when more than this percentage of the last 10 seconds' requests failed. */
  maxErrorRate: number | null;
  /** Abort on abortOnFail thresholds here (single-location runs; the server does it for several). */
  localAbort: boolean;
  /** First 16 hex digits of every trace id, so a run's traces can be found by prefix. */
  traceIdPrefix: string;
  /** Include per-second histograms in ticks (multi-location runs merge them). */
  tickHistograms: boolean;
  snapshotEveryMs?: number;
  browserPath?: string;
}

export interface EngineHooks {
  signal: AbortSignal;
  tick(point: TickPoint, info: { elapsed: number; stage: string | null }): void;
  snapshot(snapshot: SnapshotJson, info: { elapsed: number; stage: string | null }): void;
  log(message: string, level?: 'info' | 'warn' | 'error'): void;
}

export interface EngineAbort {
  reason: string;
  by: 'threshold' | 'error_rate' | 'allowlist' | 'limit' | 'script';
  /** The threshold that stopped the run (by: threshold). */
  threshold?: { metric: string; condition: string };
}

export interface EngineResult {
  snapshot: SnapshotJson;
  abort?: EngineAbort;
}

/** Thrown when an iteration is stopped (graceful stop, ramp-down, abort): not a failure. */
export class Interrupted extends Error {
  constructor() {
    super('Interrupted');
  }
}

/** One request (plus redirects) through the engine: allowlist, rate limit, cookies, traceparent, stats. */
export interface ExchangeSpec {
  method: string;
  url: URL;
  /** Lower-case names. A cookie header here is sent along with the jar's cookies. */
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  maxRedirects: number;
  agents: VuAgents;
  jar: CookieJar;
  signal: AbortSignal;
  /** Keep up to this many body bytes. */
  keepBody: number;
  /** Status ranges that pass; anything else (and status 0) counts as a failed request. */
  expected: Array<[number, number]>;
  /** The expectation as error messages show it ("200-399"). */
  expectedLabel: string;
  agg: StepAgg;
  /** The step errors are recorded under. */
  stepName: string;
}

export interface ExchangeResult {
  /** The last response of the redirect chain. */
  result: HttpResult;
  finalUrl: URL;
  /** The method of the last request (a 303 turns POST into GET). */
  method: string;
}

/** Resolves after `ms`, or early (without throwing) when the signal aborts. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Like wait, but throws Interrupted when the signal aborts. */
async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await wait(ms, signal);
  if (signal.aborted) throw new Interrupted();
}

/** Waits for `work` for at most `ms` (less if the signal aborts) without leaving a timer behind. Resolves true if it settled. */
function within(work: Promise<unknown>, ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (settled: boolean) => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(settled);
    };
    const onAbort = () => finish(false);
    work.then(
      () => finish(true),
      () => finish(true),
    );
    if (signal.aborted || ms <= 0) {
      // Still give already-settled work its microtask to win.
      void Promise.resolve().then(() => finish(false));
      return;
    }
    timer = setTimeout(() => finish(false), ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Lets timers and I/O run; used after iterations that never left the microtask queue. */
const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function thinkMs(t: Think | null | undefined): number {
  if (!t) return 0;
  const min = Math.max(0, t.min || 0);
  const max = Math.max(min, t.max ?? min);
  return (min + Math.random() * (max - min)) * 1000;
}

// ---------------------------------------------------------------- compiled flows

interface CompiledHttp {
  kind: 'http';
  step: HttpStep;
  agg: StepAgg;
  url: Template;
  query: Array<[Template, Template]>;
  headers: Array<[string, Template]>;
  body: Template | null;
  form: Array<[Template, Template]> | null;
  contentType: string | null;
  checks: Array<{ assertion: Assertion; name: string; target: Template | null }>;
  expected: Array<[number, number]>;
  needsBody: boolean;
}

interface CompiledGroup {
  kind: 'group';
  name: string;
  path: string;
  steps: Compiled[];
}

interface CompiledSleep {
  kind: 'sleep';
  think: Think;
}

interface CompiledWs {
  kind: 'ws';
  step: WsStep;
  agg: StepAgg;
  url: Template;
  headers: Array<[string, Template]>;
  messages: Template[];
}

interface CompiledBrowser {
  kind: 'browser';
  step: BrowserStep;
  agg: StepAgg;
  url: Template;
}

type Compiled = CompiledHttp | CompiledGroup | CompiledSleep | CompiledWs | CompiledBrowser;

interface CompiledScenario {
  scenario: Scenario;
  name: string;
  steps: Compiled[];
  data: DataCursor | null;
  /** Stop starting iterations (end of the executor, or the data ran out). */
  stopNew: boolean;
  /** VUs currently running an iteration loop (closed) or an iteration (open). */
  active: number;
  allocated: number;
  startedAt: number | null;
}

class VU {
  iter = 0;
  current: AbortController | null = null;
  retiring = false;
  constructor(
    readonly id: number,
    readonly agents: VuAgents,
  ) {}

  interrupt(): void {
    this.current?.abort();
  }
}

/** Spaces requests out to stay under a requests-per-second cap (with ~100ms of burst). */
class RateLimiter {
  private next = 0;
  private readonly interval: number;
  warned = false;
  constructor(rps: number) {
    this.interval = 1000 / rps;
  }

  async take(signal: AbortSignal): Promise<boolean> {
    const now = performance.now();
    this.next = Math.max(this.next, now - 100) + this.interval;
    const delay = this.next - now - 100;
    if (delay > 0) {
      await pause(delay, signal);
      return true;
    }
    return false;
  }
}

function redirectTarget(status: number, location: string | undefined, from: URL): URL | null {
  if (!location || ![301, 302, 303, 307, 308].includes(status)) return null;
  try {
    return new URL(location, from);
  } catch {
    return null;
  }
}

export class LoadEngine {
  readonly stats = new RunStats();
  private readonly hard = new AbortController();
  private readonly scenarios: CompiledScenario[];
  private readonly limiter: RateLimiter | null;
  private nextVuId = 1;
  private abortInfo: EngineAbort | null = null;
  private readonly warned = new Set<string>();
  private startPerf = 0;
  private startEpoch = 0;
  private readonly baseUrl: URL | null;
  private readonly plannedSec: number;
  readonly userAgent: string;
  private readonly resources = new Map<string, { value: unknown; dispose(): Promise<void> | void }>();
  private readonly vus: VU[] = [];
  /** k6 script tests: the transformed script, and its workers once the run starts. */
  private readonly script: K6Program | null = null;
  private scriptRunner: ScriptRunner | null = null;
  /** When the scenarios started (after setup()). */
  private execPerf = 0;
  private phase: 'setup()' | 'teardown()' | null = null;

  constructor(
    readonly plan: EnginePlan,
    readonly hooks: EngineHooks,
  ) {
    const cfg = plan.config;
    // Every running iteration listens for the hard stop.
    setMaxListeners(0, this.hard.signal);
    this.baseUrl = cfg.baseUrl ? safeUrl(cfg.baseUrl) : null;
    this.userAgent = cfg.options.userAgent?.trim() || DEFAULT_USER_AGENT;
    this.limiter = plan.limits.maxRps > 0 ? new RateLimiter(plan.limits.maxRps) : null;
    const dataRows = new Map(cfg.dataFiles.map((f) => [f.name, parseCsv(f.content).rows]));
    this.scenarios = cfg.scenarios.map((scenario) => {
      const rows = scenario.data ? dataRows.get(scenario.data.file) : undefined;
      if (scenario.data && !rows) throw new Error(`Scenario "${scenario.name}" uses data file "${scenario.data.file}", which the test doesn't have`);
      return {
        scenario,
        name: scenario.name,
        steps: this.compile(scenario.name, scenario.flow, ''),
        data: scenario.data && rows ? new DataCursor(rows, scenario.data, plan.segment) : null,
        stopNew: false,
        active: 0,
        allocated: 0,
        startedAt: null,
      };
    });
    this.plannedSec = testDuration(cfg.scenarios);
    if (typeof cfg.script === 'string') {
      const env: Record<string, string> = { ...(cfg.baseUrl ? { BASE_URL: cfg.baseUrl } : {}), ...(cfg.variables ?? {}) };
      const program = compileScript(cfg.script, env);
      if (program.errors.length) throw new Error(`The k6 script can’t run: ${issueText(program.errors[0]!)}`);
      this.script = program;
    }
  }

  private compile(scenario: string, steps: FlowStep[], group: string): Compiled[] {
    return steps.map((s): Compiled => {
      switch (s.kind) {
        case 'group': {
          const path = `${group}::${s.name}`;
          return { kind: 'group', name: s.name, path, steps: this.compile(scenario, s.steps, path) };
        }
        case 'sleep':
          return { kind: 'sleep', think: s.think };
        case 'ws':
          return {
            kind: 'ws',
            step: s,
            agg: this.stats.step(scenario, group, s.id, s.name, 'WS'),
            url: compileTemplate(s.url),
            headers: (s.headers ?? []).filter((h) => h.name.trim()).map((h) => [h.name.trim(), compileTemplate(h.value)]),
            messages: (s.messages ?? []).map((m) => compileTemplate(m)),
          };
        case 'browser':
          return { kind: 'browser', step: s, agg: this.stats.step(scenario, group, s.id, s.name, 'PAGE'), url: compileTemplate(s.url) };
        case 'http': {
          const bodyType = s.bodyType ?? (s.body ? 'raw' : 'none');
          const checks = (s.checks ?? []).map((a) => ({
            assertion: a,
            name: describeAssertion(a),
            target: typeof a.target === 'string' && a.target.includes('{{') ? compileTemplate(a.target) : null,
          }));
          const extract = s.extract ?? [];
          return {
            kind: 'http',
            step: s,
            agg: this.stats.step(scenario, group, s.id, s.name, s.method),
            url: compileTemplate(s.url),
            query: (s.query ?? []).filter((q) => q.name.trim()).map((q) => [compileTemplate(q.name), compileTemplate(q.value)]),
            headers: (s.headers ?? []).filter((h) => h.name.trim()).map((h) => [h.name.trim(), compileTemplate(h.value)]),
            body: bodyType === 'json' || bodyType === 'raw' ? compileTemplate(s.body ?? '') : null,
            form: bodyType === 'form' ? (s.form ?? []).filter((f) => f.name.trim()).map((f) => [compileTemplate(f.name), compileTemplate(f.value)]) : null,
            contentType: bodyType === 'json' ? 'application/json' : bodyType === 'form' ? 'application/x-www-form-urlencoded' : null,
            checks,
            expected: parseStatusRanges(s.expectedStatus?.trim() || '200-399'),
            needsBody: checks.some((c) => c.assertion.source === 'body' || c.assertion.source === 'json') || extract.some((e) => e.source === 'json' || e.source === 'regex'),
          };
        }
      }
    });
  }

  /** A per-run resource (the browser pool), created on first use and disposed when the run ends. */
  resource<T>(key: string, create: () => { value: T; dispose(): Promise<void> | void }): T {
    let r = this.resources.get(key);
    if (!r) {
      r = create();
      this.resources.set(key, r);
    }
    return r.value as T;
  }

  warnOnce(key: string, message: string, level: 'info' | 'warn' | 'error' = 'warn'): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.hooks.log(message, level);
  }

  /** Stops the run now: running iterations are interrupted. */
  abort(info: EngineAbort): void {
    if (!this.abortInfo) {
      this.abortInfo = info;
      this.hooks.log(`Aborting: ${info.reason}`, 'warn');
    }
    this.hard.abort();
  }

  private elapsed(): number {
    return this.startPerf ? (performance.now() - this.startPerf) / 1000 : 0;
  }

  private stageLabel(): string | null {
    if (this.phase) return this.phase;
    const t = this.execPerf ? (performance.now() - this.execPerf) / 1000 : 0;
    for (const sc of this.scenarios) {
      const local = t - (sc.scenario.executor.startTime ?? 0);
      if (local < 0 || local >= executorDuration(sc.scenario.executor)) continue;
      const st = stageAt(sc.scenario.executor, local);
      if (st) return `${this.scenarios.length > 1 ? `${sc.name}: ` : ''}stage ${st.index + 1} of ${st.count}`;
    }
    return null;
  }

  private activeVus(): number {
    let n = 0;
    for (const sc of this.scenarios) n += sc.active;
    return n;
  }

  private allocatedVus(): number {
    let n = 0;
    for (const sc of this.scenarios) n += sc.allocated;
    return n;
  }

  async run(): Promise<EngineResult> {
    const outer = this.hooks.signal;
    const onOuter = () => this.hard.abort();
    if (outer.aborted) this.hard.abort();
    else outer.addEventListener('abort', onOuter, { once: true });
    this.startPerf = performance.now();
    this.startEpoch = Date.now();
    this.stats.startedAt = this.startEpoch;
    const totalVus = this.plan.config.scenarios.reduce((n, s) => n + (EXECUTOR_META[s.executor.type].model === 'open' ? (s.executor.preAllocatedVUs ?? 1) : 0), 0);
    this.hooks.log(
      `Starting ${this.plan.config.scenarios.length} scenario(s) at ${this.plan.location} for about ${Math.round(this.plannedSec)}s` +
        (totalVus ? ` (${totalVus} pre-allocated VUs)` : ''),
    );
    let tickTimer: NodeJS.Timeout | null = null;
    let lastSnapshot = performance.now();
    let lastThresholdCheck = 0;
    const snapshotEvery = this.plan.snapshotEveryMs ?? 5000;
    const emitTick = (at: number) => {
      const elapsed = this.elapsed();
      const vus = this.activeVus();
      const point = this.stats.takeTick(at, elapsed, vus, this.plan.tickHistograms);
      const stage = this.stageLabel();
      this.hooks.tick(point, { elapsed, stage });
      this.guard(elapsed, lastThresholdCheck);
      if (elapsed - lastThresholdCheck >= 2) lastThresholdCheck = elapsed;
      if (performance.now() - lastSnapshot >= snapshotEvery) {
        lastSnapshot = performance.now();
        this.stats.elapsed = elapsed;
        this.stats.endedAt = Date.now();
        this.hooks.snapshot(this.stats.toJSON(), { elapsed, stage });
      }
    };
    const schedule = () => {
      const now = Date.now();
      const nextBoundary = Math.floor(now / 1000) * 1000 + 1000;
      tickTimer = setTimeout(() => {
        emitTick(nextBoundary - 1000);
        schedule();
      }, nextBoundary - now);
    };
    schedule();
    this.execPerf = this.startPerf;
    try {
      if (this.script) {
        const { ScriptRunner } = await import('./k6-host');
        this.scriptRunner = new ScriptRunner(this, this.script);
        this.phase = 'setup()';
        const ready = await this.scriptRunner.setup(this.hard.signal);
        this.phase = null;
        if (!ready) this.hard.abort();
        // Scenario start times and stages count from the end of setup(), like k6.
        this.execPerf = performance.now();
      }
      if (!this.hard.signal.aborted) await Promise.all(this.scenarios.map((sc) => this.runScenario(sc)));
      if (this.scriptRunner) {
        this.phase = 'teardown()';
        await this.scriptRunner.teardown(this.hard.signal.aborted);
        this.phase = null;
      }
    } finally {
      if (tickTimer) clearTimeout(tickTimer);
      outer.removeEventListener('abort', onOuter);
      await this.scriptRunner?.dispose();
      for (const r of this.resources.values()) await Promise.resolve(r.dispose()).catch(() => {});
      this.resources.clear();
      for (const vu of this.vus) vu.agents.destroy();
    }
    const end = Date.now();
    const elapsed = this.elapsed();
    this.hooks.tick(this.stats.takeTick(Math.floor(end / 1000) * 1000, elapsed, 0, this.plan.tickHistograms), { elapsed, stage: null });
    this.stats.elapsed = elapsed;
    this.stats.endedAt = end;
    const snapshot = this.stats.toJSON();
    const t = this.stats.totals();
    this.hooks.log(`Finished after ${elapsed.toFixed(1)}s: ${t.reqs} requests (${t.failed} failed), ${t.iterations} iterations${t.dropped ? `, ${t.dropped} dropped` : ''}`);
    return this.abortInfo ? { snapshot, abort: this.abortInfo } : { snapshot };
  }

  /** The error-rate guard and abortOnFail thresholds, once a second. */
  private guard(elapsed: number, lastThresholdCheck: number): void {
    if (this.hard.signal.aborted) return;
    const max = this.plan.maxErrorRate;
    if (max !== null && max > 0 && max < 100) {
      const { reqs, failed } = this.stats.recentErrors();
      if (reqs >= 50 && (failed / reqs) * 100 > max) {
        this.abort({ by: 'error_rate', reason: `${((failed / reqs) * 100).toFixed(1)}% of requests failed over the last 10 seconds (the limit is ${max}%)` });
        return;
      }
    }
    if (!this.plan.localAbort || elapsed - lastThresholdCheck < 2) return;
    const specs = this.plan.config.thresholds.filter((t) => t.abortOnFail);
    if (!specs.length) return;
    const failing = evaluateThresholds(this.stats, specs, { elapsedSec: elapsed, abortOnly: true }).find((r) => !r.ok && !r.error);
    if (failing) {
      this.abort({
        by: 'threshold',
        reason: `Threshold ${failing.metric} ${failing.condition} failed (observed ${formatThresholdValue(failing.metric, failing.condition, failing.observed)})`,
        threshold: { metric: failing.metric, condition: failing.condition },
      });
    }
  }

  // ---------------------------------------------------------------- executors

  private newVu(sc: CompiledScenario): VU | null {
    if (this.allocatedVus() >= this.plan.limits.maxVus) {
      this.warnOnce('vu-cap', `Reached the limit of ${this.plan.limits.maxVus} VUs for this location`);
      return null;
    }
    if (this.script && this.allocatedVus() >= MAX_SCRIPT_VUS) {
      this.warnOnce('vu-cap', `Reached the limit of ${MAX_SCRIPT_VUS} script VUs for this location (each one is a JavaScript worker); add locations for more`);
      return null;
    }
    sc.allocated++;
    this.stats.observeVus(this.allocatedVus());
    const vu = new VU(this.nextVuId++, new VuAgents(Boolean(this.plan.config.options.insecureTls)));
    this.vus.push(vu);
    return vu;
  }

  private async runScenario(sc: CompiledScenario): Promise<void> {
    const ex = sc.scenario.executor;
    const startTime = Math.max(0, ex.startTime ?? 0) * 1000;
    if (startTime) await wait(startTime - (performance.now() - this.execPerf), this.hard.signal);
    if (this.hard.signal.aborted) return;
    sc.startedAt = performance.now();
    switch (EXECUTOR_META[ex.type].model) {
      case 'closed':
        return this.runClosed(sc);
      case 'iterations':
        return this.runIterations(sc);
      case 'open':
        return this.runOpen(sc);
    }
  }

  private scenarioElapsed(sc: CompiledScenario): number {
    return sc.startedAt === null ? 0 : (performance.now() - sc.startedAt) / 1000;
  }

  /** Waits for in-flight work up to the graceful stop, then interrupts what's left. */
  private async drain(sc: CompiledScenario, vus: Iterable<VU>, pending: Iterable<Promise<unknown>>): Promise<void> {
    sc.stopNew = true;
    const all = Promise.all([...pending]);
    const grace = gracefulStopOf(sc.scenario.executor) * 1000;
    if (!(await within(all, grace, this.hard.signal))) for (const vu of vus) vu.interrupt();
    await all;
  }

  /** constant-vus and ramping-vus. */
  private async runClosed(sc: CompiledScenario): Promise<void> {
    const ex = sc.scenario.executor;
    const duration = executorDuration(ex);
    const rampDownMs = Math.max(0, ex.gracefulRampDown ?? 30) * 1000;
    const loops = new Map<VU, Promise<void>>();
    const idle: VU[] = [];
    const running: VU[] = [];
    const startLoop = (vu: VU) => {
      vu.retiring = false;
      running.push(vu);
      sc.active++;
      const loop = (async () => {
        // Never finish synchronously: the bookkeeping below must run after the loop is registered.
        await Promise.resolve();
        try {
          while (!vu.retiring && !sc.stopNew && !this.hard.signal.aborted) {
            if (!(await this.iteration(sc, vu))) break;
          }
        } finally {
          sc.active--;
          loops.delete(vu);
          const i = running.indexOf(vu);
          if (i >= 0) running.splice(i, 1);
          if (!sc.stopNew) idle.push(vu);
        }
      })();
      loops.set(vu, loop);
    };
    while (!this.hard.signal.aborted && !sc.stopNew) {
      const t = this.scenarioElapsed(sc);
      if (t >= duration) break;
      const target = targetVusAt(ex, t);
      while (running.length < target && !sc.stopNew && !this.hard.signal.aborted) {
        const vu = idle.pop() ?? this.newVu(sc);
        if (!vu) break;
        startLoop(vu);
      }
      // Ramp down newest first; each retiring VU finishes its iteration within gracefulRampDown.
      for (let i = running.length - 1; i >= 0 && running.filter((v) => !v.retiring).length > target; i--) {
        const vu = running[i]!;
        if (vu.retiring) continue;
        vu.retiring = true;
        const timer = setTimeout(() => vu.interrupt(), rampDownMs);
        void loops.get(vu)?.finally(() => clearTimeout(timer));
      }
      await wait(50, this.hard.signal);
    }
    await this.drain(sc, [...running], [...loops.values()]);
  }

  /** per-vu-iterations and shared-iterations. */
  private async runIterations(sc: CompiledScenario): Promise<void> {
    const ex = sc.scenario.executor;
    const vuCount = Math.max(0, Math.floor(ex.vus ?? 1));
    const perVu = Math.max(0, Math.floor(ex.iterations ?? 1));
    let shared = ex.type === 'shared-iterations' ? perVu : 0;
    const vus: VU[] = [];
    const loops: Promise<void>[] = [];
    for (let i = 0; i < vuCount; i++) {
      const vu = this.newVu(sc);
      if (!vu) break;
      vus.push(vu);
      sc.active++;
      loops.push(
        (async () => {
          try {
            let mine = 0;
            while (!sc.stopNew && !this.hard.signal.aborted) {
              if (ex.type === 'shared-iterations') {
                if (shared <= 0) break;
                shared--;
              } else if (mine >= perVu) break;
              mine++;
              if (!(await this.iteration(sc, vu))) break;
            }
          } finally {
            sc.active--;
          }
        })(),
      );
    }
    await within(Promise.all(loops), executorDuration(ex) * 1000, this.hard.signal);
    await this.drain(sc, vus, loops);
  }

  /** constant-arrival-rate and ramping-arrival-rate. */
  private async runOpen(sc: CompiledScenario): Promise<void> {
    const ex = sc.scenario.executor;
    const duration = executorDuration(ex);
    const total = totalArrivals(ex);
    const maxVus = Math.max(ex.maxVUs ?? 0, ex.preAllocatedVUs ?? 1);
    const idle: VU[] = [];
    const all: VU[] = [];
    for (let i = 0; i < Math.max(1, ex.preAllocatedVUs ?? 1); i++) {
      const vu = this.newVu(sc);
      if (!vu) break;
      idle.push(vu);
      all.push(vu);
    }
    const inflight = new Set<Promise<void>>();
    let started = 0;
    let dropped = 0;
    while (!this.hard.signal.aborted && !sc.stopNew && started < total) {
      const t = this.scenarioElapsed(sc);
      if (t >= duration) break;
      const due = arrivalsBy(ex, t);
      while (started < due && !sc.stopNew) {
        started++;
        let vu = idle.pop();
        if (!vu && sc.allocated < maxVus) {
          vu = this.newVu(sc) ?? undefined;
          if (vu) {
            all.push(vu);
            if (sc.allocated === (ex.preAllocatedVUs ?? 1) + 1) this.hooks.log(`${sc.name}: the pre-allocated VUs are all busy; allocating more (up to ${maxVus})`, 'warn');
          }
        }
        if (!vu) {
          dropped++;
          this.stats.dropped(sc.name);
          if (dropped === 1) this.hooks.log(`${sc.name}: all ${sc.allocated} VUs are busy, so iterations are being dropped; raise maxVUs or lower the rate`, 'warn');
          continue;
        }
        const v = vu;
        sc.active++;
        const p = this.iteration(sc, v).then(
          (more) => {
            sc.active--;
            inflight.delete(p);
            if (more) idle.push(v);
            else sc.stopNew = true;
          },
          () => {
            sc.active--;
            inflight.delete(p);
            idle.push(v);
          },
        );
        inflight.add(p);
      }
      await wait(4, this.hard.signal);
    }
    await this.drain(sc, all, [...inflight]);
  }

  // ---------------------------------------------------------------- iterations

  /** Runs one iteration. Returns false when the VU should stop (its data ran out). */
  private async iteration(sc: CompiledScenario, vu: VU): Promise<boolean> {
    if (this.scriptRunner) return this.scriptIteration(sc, vu, this.scriptRunner);
    const row = sc.data ? sc.data.row(vu.id, vu.iter) : null;
    if (sc.data && !row) {
      if (sc.data.exhausted) this.warnOnce(`data-${sc.name}`, `${sc.name}: every row of "${sc.data.binding.file}" has been used once, so the scenario stops`, 'info');
      else this.warnOnce(`data-${sc.name}`, `${sc.name}: "${sc.data.binding.file}" has no rows for this location, so the scenario stops`, 'warn');
      sc.stopNew = true;
      return false;
    }
    if (this.hard.signal.aborted) return false;
    const ac = new AbortController();
    vu.current = ac;
    const onHard = () => ac.abort();
    this.hard.signal.addEventListener('abort', onHard, { once: true });
    const scope: TemplateScope = {
      vars: {},
      row,
      test: this.plan.config.variables ?? {},
      secrets: this.plan.secrets,
      vu: vu.id,
      iter: vu.iter,
      scenario: sc.name,
      location: this.plan.location,
      missing: (name) => this.warnOnce(`var-${name}`, `{{${name}}} is not defined (no variable, data column or extracted value has that name); it renders as an empty string`),
    };
    const jar = new CookieJar();
    const start = performance.now();
    try {
      await this.steps(sc, sc.steps, vu, scope, jar, ac.signal);
      this.stats.iteration(sc.name, performance.now() - start);
    } catch (err) {
      if (err instanceof Interrupted || ac.signal.aborted) this.stats.iteration(sc.name, 0, true);
      else {
        this.stats.iteration(sc.name, performance.now() - start);
        this.stats.error('script', '', { at: Date.now(), method: '', url: '', status: null, message: err instanceof Error ? err.message : String(err) });
        this.warnOnce(`iter-${err instanceof Error ? err.message : String(err)}`, `${sc.name}: iteration failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
      }
    } finally {
      this.hard.signal.removeEventListener('abort', onHard);
      vu.current = null;
      vu.iter++;
      if (this.plan.config.options.freshConnections) vu.agents.reset();
    }
    // An iteration that failed before any I/O never yielded; without this a VU would starve timers forever.
    if (performance.now() - start < 1) await yieldToLoop();
    return !this.hard.signal.aborted;
  }

  /** One call of the scenario's exported function on the VU's worker. */
  private async scriptIteration(sc: CompiledScenario, vu: VU, runner: ScriptRunner): Promise<boolean> {
    if (this.hard.signal.aborted) return false;
    const ac = new AbortController();
    vu.current = ac;
    const onHard = () => ac.abort();
    this.hard.signal.addEventListener('abort', onHard, { once: true });
    const start = performance.now();
    try {
      const startedAt = this.startEpoch + ((sc.startedAt ?? this.execPerf) - this.startPerf);
      const out = await runner.iteration(sc.scenario, vu, ac.signal, Math.round(startedAt));
      if (out.interrupted || ac.signal.aborted) this.stats.iteration(sc.name, 0, true);
      else {
        this.stats.iteration(sc.name, performance.now() - start);
        if (out.error) {
          this.stats.error('script', '', { at: Date.now(), method: '', url: '', status: null, message: out.error });
          this.warnOnce(`iter-${out.error}`, `${sc.name}: iteration failed: ${out.error}`, 'error');
        }
      }
    } finally {
      this.hard.signal.removeEventListener('abort', onHard);
      vu.current = null;
      vu.iter++;
      if (this.plan.config.options.freshConnections) vu.agents.reset();
    }
    if (performance.now() - start < 1) await yieldToLoop();
    return !this.hard.signal.aborted;
  }

  isInterrupted(err: unknown): boolean {
    return err instanceof Interrupted;
  }

  private async steps(sc: CompiledScenario, steps: Compiled[], vu: VU, scope: TemplateScope, jar: CookieJar, signal: AbortSignal): Promise<void> {
    for (const step of steps) {
      if (signal.aborted) throw new Interrupted();
      switch (step.kind) {
        case 'group': {
          const start = performance.now();
          await this.steps(sc, step.steps, vu, scope, jar, signal);
          this.stats.group(sc.name, step.path, performance.now() - start);
          break;
        }
        case 'sleep':
          await pause(thinkMs(step.think), signal);
          break;
        case 'http':
          await this.http(step, vu, scope, jar, signal);
          if (step.step.think) await pause(thinkMs(step.step.think), signal);
          break;
        case 'ws': {
          const { runWsStep } = await import('./ws');
          await runWsStep(this, step.step, step.agg, step.url(scope), step.headers.map(([k, v]) => [k, v(scope)]), step.messages.map((m) => m(scope)), signal);
          if (step.step.think) await pause(thinkMs(step.step.think), signal);
          break;
        }
        case 'browser': {
          const { runBrowserStep } = await import('./browser');
          await runBrowserStep(this, step.step, step.agg, step.url(scope), signal);
          if (step.step.think) await pause(thinkMs(step.step.think), signal);
          break;
        }
      }
    }
  }

  /** Resolves a step URL against the base URL and checks the allowlist. */
  resolveUrl(raw: string, ws = false): URL {
    let url: URL;
    try {
      url = this.baseUrl ? new URL(raw, this.baseUrl) : new URL(raw);
    } catch {
      throw new Error(`"${raw}" is not a valid URL${this.baseUrl ? '' : ' (set a base URL to use paths)'}`);
    }
    if (ws && (url.protocol === 'http:' || url.protocol === 'https:')) url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ok = ws ? url.protocol === 'ws:' || url.protocol === 'wss:' : url.protocol === 'http:' || url.protocol === 'https:';
    if (!ok) throw new Error(`Unsupported URL scheme in "${url.href}"`);
    return url;
  }

  /** Throws (and aborts the run) when a host is not allowlisted. */
  checkAllowed(url: URL): void {
    const port = url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80');
    if (hostAllowed(url.hostname, port, this.plan.allow)) return;
    this.abort({ by: 'allowlist', reason: `${url.host} is not on the load testing allowlist; an admin can add and verify it under Load tests → Allowlist` });
    throw new Interrupted();
  }

  traceparent(): string {
    return `00-${this.plan.traceIdPrefix}${crypto.randomBytes(8).toString('hex')}-${crypto.randomBytes(8).toString('hex')}-01`;
  }

  async limit(signal: AbortSignal): Promise<void> {
    if (!this.limiter) return;
    if ((await this.limiter.take(signal)) && !this.limiter.warned) {
      this.limiter.warned = true;
      this.hooks.log(`Requests are being throttled to ${this.plan.limits.maxRps}/s by the server's load test limits`, 'warn');
    }
  }

  /** Sends one request and follows its redirects; every hop is recorded. Throws Interrupted when stopped. */
  async exchange(x: ExchangeSpec): Promise<ExchangeResult> {
    const headers = { ...x.headers };
    const userCookie = headers.cookie;
    let { url, body, method } = x;
    let result: HttpResult | null = null;
    let finalUrl = url;
    for (let hop = 0; hop <= x.maxRedirects; hop++) {
      this.checkAllowed(url);
      await this.limit(x.signal);
      const cookie = x.jar.header(url);
      const h: Record<string, string> = { ...headers, traceparent: this.traceparent() };
      if (cookie || userCookie) h.cookie = [userCookie, cookie].filter(Boolean).join('; ');
      else delete h.cookie;
      if (body) h['content-length'] = String(body.length);
      else delete h['content-length'];
      const r = await timedRequest({
        method,
        url,
        headers: h,
        body,
        timeoutMs: x.timeoutMs,
        agents: x.agents,
        insecureTls: Boolean(this.plan.config.options.insecureTls),
        signal: x.signal,
        keepBody: x.keepBody,
      });
      result = r;
      if (r.aborted) throw new Interrupted();
      const failed = r.status === 0 || !x.expected.some(([lo, hi]) => r.status >= lo && r.status <= hi);
      this.stats.request(x.agg, { status: r.status, failed, ...r.timings, bytesIn: r.bytesIn, bytesOut: r.bytesOut });
      if (failed) {
        const cls = r.error?.class ?? (r.status >= 500 ? 'http_5xx' : r.status >= 400 ? 'http_4xx' : 'other');
        this.stats.error(cls, x.stepName, {
          at: Date.now(),
          method,
          url: url.href,
          status: r.status || null,
          message: r.error?.message ?? `HTTP ${r.status} (expected ${x.expectedLabel})`,
          response: r.status ? bodyText(r).slice(0, 512) : undefined,
        });
      }
      x.jar.setAll(r.headers['set-cookie'], url);
      finalUrl = url;
      const next = hop < x.maxRedirects ? redirectTarget(r.status, r.headers.location, url) : null;
      if (!next) break;
      if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === 'POST')) {
        if (method !== 'HEAD') method = 'GET';
        body = undefined;
        delete headers['content-type'];
      }
      url = next;
    }
    return { result: result!, finalUrl, method };
  }

  private async http(c: CompiledHttp, vu: VU, scope: TemplateScope, jar: CookieJar, signal: AbortSignal): Promise<void> {
    const s = c.step;
    const url = this.resolveUrl(c.url(scope));
    for (const [k, v] of c.query) url.searchParams.append(k(scope), v(scope));
    const headers: Record<string, string> = { 'user-agent': this.userAgent, accept: '*/*', 'x-opsvorn-loadtest': this.plan.runId };
    for (const [name, value] of c.headers) headers[name.toLowerCase()] = value(scope);
    let body: Buffer | undefined;
    if (c.body) body = Buffer.from(c.body(scope));
    else if (c.form) body = Buffer.from(new URLSearchParams(c.form.map(([k, v]) => [k(scope), v(scope)])).toString());
    if (body && c.contentType && !headers['content-type']) headers['content-type'] = c.contentType;
    const { result, finalUrl, method } = await this.exchange({
      method: s.method,
      url,
      headers,
      body,
      timeoutMs: s.timeoutMs ?? this.plan.config.options.httpTimeoutMs ?? 30_000,
      maxRedirects: s.followRedirects === false ? 0 : (this.plan.config.options.maxRedirects ?? 10),
      agents: vu.agents,
      jar,
      signal,
      keepBody: c.needsBody ? KEEP_BODY_BYTES : ERROR_BODY_BYTES,
      expected: c.expected,
      expectedLabel: s.expectedStatus?.trim() || '200-399',
      agg: c.agg,
      stepName: s.name,
    });
    const needsText = c.needsBody;
    const text = needsText ? bodyText(result) : '';
    const flat = flatHeaders(result.headers);
    if (c.checks.length) {
      const ctx = { statusCode: result.status, headers: flat, body: text, latencyMs: result.timings.duration };
      const assertions = c.checks.map((ch) => (ch.target ? { ...ch.assertion, target: ch.target(scope) } : ch.assertion));
      const results = evaluateAssertions(assertions, ctx);
      results.forEach((r, i) => {
        const name = c.checks[i]!.name;
        this.stats.check(c.agg, name, r.passed);
        if (!r.passed) this.stats.error('check', s.name, { at: Date.now(), method, url: finalUrl.href, status: result.status || null, message: `Check failed: ${r.message}` });
      });
    }
    for (const ex of s.extract ?? []) {
      let value: unknown;
      if (ex.source === 'status') value = result.status;
      else if (ex.source === 'header') value = flat[(ex.path ?? '').toLowerCase()];
      else if (ex.source === 'cookie') value = jar.get(ex.path ?? '');
      else if (ex.source === 'json') {
        try {
          value = jsonQuery(JSON.parse(text), ex.path || '$')[0];
        } catch {
          value = undefined;
        }
      } else if (ex.source === 'regex' && ex.path) {
        try {
          const m = new RegExp(ex.path).exec(text);
          value = m ? (m[1] ?? m[0]) : undefined;
        } catch {
          value = undefined;
        }
      }
      if (value === undefined || value === null) {
        this.warnOnce(`extract-${s.id}-${ex.name}`, `${s.name}: could not extract "${ex.name}" (${ex.source}${ex.path ? ` ${ex.path}` : ''}) from the response`);
        continue;
      }
      scope.vars[ex.name] = typeof value === 'string' ? value : JSON.stringify(value);
    }
  }
}

function safeUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** Runs a plan to completion (or until the signal aborts). */
export function runEngine(plan: EnginePlan, hooks: EngineHooks): Promise<EngineResult> {
  return new LoadEngine(plan, hooks).run();
}
