// The main-thread half of k6 script runs. Every VU is a worker thread running k6-worker.mjs; its
// http.* calls arrive here, go through the engine's exchange() (allowlist, rate limit, cookies,
// redirects, stats, traceparent) and the reply wakes the blocked worker. setup() and teardown() run
// on their own worker as VU 0, like k6.
import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import type { Scenario } from '../shared/loadtest';
import { CookieJar } from './cookies';
import type { EngineAbort, EngineHooks, EnginePlan, ExchangeResult, ExchangeSpec } from './engine';
import { bodyBytes, bodyText, VuAgents, type HttpResult } from './http';
import type { K6Program } from './k6';
import { RunStats, type ErrorClass, type StepAgg } from './stats';

const WORKER_PATH = fileURLToPath(new URL('./k6-worker.mjs', import.meta.url));

/** The init code (module top level) must finish within this. */
export const INIT_TIMEOUT_MS = 30_000;
/** An interrupted VU gets this long to unwind before its thread is terminated. */
const STOP_GRACE_MS = 2_000;
/** Teardown after an aborted run gets at most this long. */
const ABORTED_TEARDOWN_MS = 10_000;
const MAX_STEPS_PER_SCENARIO = 100;
const MAX_LOG_LINES = 200;
const MAX_SETUP_DATA = 5 * 1024 * 1024;
const BATCH_PARALLEL = 20;
const KEEP_BODY_BYTES = 1024 * 1024;
const ERROR_BODY_BYTES = 2048;
const DEFAULT_TIMEOUT_MS = 60_000;
/** V8 heap cap per VU. */
export const WORKER_HEAP_MB = 128;

/** What the script runner needs from the engine (kept as an interface so the two files don't import each other's values). */
export interface ScriptHost {
  readonly stats: RunStats;
  readonly plan: EnginePlan;
  readonly hooks: EngineHooks;
  readonly userAgent: string;
  warnOnce(key: string, message: string, level?: 'info' | 'warn' | 'error'): void;
  abort(info: EngineAbort): void;
  resolveUrl(raw: string): URL;
  exchange(spec: ExchangeSpec): Promise<ExchangeResult>;
  isInterrupted(err: unknown): boolean;
}

/** A request as the worker sends it. */
interface WireRequest {
  method: string;
  url: string;
  body: string | null;
  binary: boolean;
  headers: Record<string, string>;
  name: string | null;
  group: string;
  timeout: number | null;
  redirects: number | null;
  responseType: 'text' | 'binary' | 'none';
  auth: string | null;
  /** null: the default (200-399); []: no status counts as failed. */
  expected: Array<[number, number]> | null;
}

interface WireCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  http_only: boolean;
  secure: boolean;
  max_age: number;
  expires: number;
}

type WireResponse =
  | { interrupted: true }
  | {
      step: string;
      status: number;
      statusText: string;
      proto: string;
      url: string;
      remoteIp: string;
      remotePort: number;
      headers: Record<string, string>;
      cookies: Record<string, WireCookie[]>;
      timings: Record<string, number>;
      error: string;
      errorCode: number;
      body: string | null;
      binary: boolean;
    };

interface Done {
  ok: boolean;
  interrupted: boolean;
  error: string | null;
  /** setup()'s return value as JSON (null when it returned nothing). */
  data: string | null;
  /** The call ended before its promise settled: the worker is not reusable. */
  dirty: boolean;
}

interface CallCtx {
  scenario: string;
  agents: VuAgents;
  signal: AbortSignal;
}

export interface ScriptOutcome {
  interrupted: boolean;
  error: string | null;
}

class ScriptVu {
  readonly worker: Worker;
  readonly port: MessagePort;
  readonly sync: Int32Array;
  readonly jar = new CookieJar();
  readonly ready: Promise<string | null>;
  exports: string[] = [];
  dataSent = false;
  dead = false;
  ctx: CallCtx | null = null;
  pending: ((done: Done) => void) | null = null;
  private readyResolve!: (error: string | null) => void;

  constructor(
    readonly id: number,
    workerData: Record<string, unknown>,
  ) {
    const sab = new SharedArrayBuffer(8);
    this.sync = new Int32Array(sab);
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    this.ready = new Promise((resolve) => (this.readyResolve = resolve));
    this.worker = new Worker(WORKER_PATH, {
      workerData: { ...workerData, vuId: id, sync: sab, replyPort: port2 },
      transferList: [port2],
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
      // No loaders, flags or server environment inside the VU.
      execArgv: [],
      env: {},
    });
  }

  markReady(error: string | null): void {
    this.readyResolve(error);
  }

  /** Ends the pending call (if any) with `done`. */
  settle(done: Done): void {
    const p = this.pending;
    this.pending = null;
    p?.(done);
  }

  kill(): void {
    if (this.dead) return;
    this.dead = true;
    this.markReady('The VU stopped before its init code finished');
    this.settle({ ok: false, interrupted: true, error: null, data: null, dirty: true });
    this.port.close();
    void this.worker.terminate();
  }
}

/** "Content-Type" style header names, multi-value headers joined like k6 does. */
function canonicalHeaders(headers: HttpResult['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const name = k
      .split('-')
      .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
      .join('-');
    out[name] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function responseCookies(setCookie: string[] | undefined): Record<string, WireCookie[]> {
  const out: Record<string, WireCookie[]> = {};
  for (const header of setCookie ?? []) {
    const [pair, ...attrs] = header.split(';');
    const eq = pair?.indexOf('=') ?? -1;
    if (!pair || eq <= 0) continue;
    const c: WireCookie = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: '', path: '', http_only: false, secure: false, max_age: 0, expires: 0 };
    for (const attr of attrs) {
      const i = attr.indexOf('=');
      const key = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
      const val = i < 0 ? '' : attr.slice(i + 1).trim();
      if (key === 'domain') c.domain = val;
      else if (key === 'path') c.path = val;
      else if (key === 'httponly') c.http_only = true;
      else if (key === 'secure') c.secure = true;
      else if (key === 'max-age') c.max_age = Number(val) || 0;
      else if (key === 'expires') c.expires = Date.parse(val) || 0;
    }
    (out[c.name] ??= []).push(c);
  }
  return out;
}

const ERROR_CODES: Partial<Record<ErrorClass, number>> = { timeout: 1050, dns: 1100, connection_refused: 1210, connection_reset: 1220, tls: 1300, other: 1000 };

/** k6's error_code: transport errors by kind, and 1000 + status for 4xx and 5xx. */
function errorCode(result: HttpResult): number {
  if (result.error) return ERROR_CODES[result.error.class] ?? 1000;
  return result.status >= 400 ? 1000 + result.status : 0;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(lanes);
  return out;
}

/** Runs one script test's VUs, setup() and teardown(). */
export class ScriptRunner {
  private readonly vus = new Map<number, ScriptVu>();
  private readonly workerData: Record<string, unknown>;
  private readonly stepCache = new Map<string, StepAgg>();
  private readonly stepCounts = new Map<string, number>();
  private readonly iterInTest = new Map<string, number>();
  /** setup() and teardown() each get a fresh VU, like k6. */
  private readonly special = new Set<ScriptVu>();
  private readonly redact: string[];
  private setupData: string | null = null;
  private logLines = 0;
  private failedStart = false;
  private setupFailed = false;

  constructor(
    private readonly host: ScriptHost,
    private readonly program: K6Program,
  ) {
    const cfg = host.plan.config;
    const env: Record<string, string> = {};
    if (cfg.baseUrl) env.BASE_URL = cfg.baseUrl;
    Object.assign(env, cfg.variables ?? {}, host.plan.secrets);
    this.redact = Object.values(host.plan.secrets)
      .filter((v) => v.length >= 4)
      .sort((a, b) => b.length - a.length);
    this.workerData = {
      code: program.code,
      env,
      files: Object.fromEntries(cfg.dataFiles.map((f) => [f.name, f.content])),
      options: { discardResponseBodies: program.runtime.discardResponseBodies, throwOnError: program.runtime.throwOnError },
      testStart: Date.now(),
    };
  }

  private get stats(): RunStats {
    return this.host.stats;
  }

  // ------------------------------------------------------------ workers

  private spawn(id: number): ScriptVu {
    const vu = new ScriptVu(id, this.workerData);
    vu.worker.on('message', (m: { t: string } & Record<string, unknown>) => this.onMessage(vu, m));
    vu.worker.on('error', (err: Error) => {
      const message = (err as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY' ? `ran out of memory (each VU may use ${WORKER_HEAP_MB} MB)` : err.message;
      if (!vu.dead) this.host.abort({ by: 'script', reason: `VU ${id} crashed: ${message}` });
      vu.kill();
    });
    vu.worker.on('exit', () => vu.kill());
    return vu;
  }

  /** Waits for a VU's init code. Returns false (and aborts the run) when the script can't start. */
  private async started(vu: ScriptVu, signal: AbortSignal, checkExports = true): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(`the init code didn’t finish within ${INIT_TIMEOUT_MS / 1000}s`), INIT_TIMEOUT_MS);
    });
    const onAbort = () => vu.kill();
    signal.addEventListener('abort', onAbort, { once: true });
    const error = await Promise.race([vu.ready, timeout]);
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    if (error === null) {
      if (!checkExports) return true;
      const missing = this.needed().filter((fn) => !vu.exports.includes(fn));
      if (!missing.length) return true;
      this.failStart(`the script doesn’t export ${missing.map((f) => `a function named "${f}"`).join(' or ')}`);
    } else if (!signal.aborted) this.failStart(error);
    vu.kill();
    return false;
  }

  private needed(): string[] {
    const fns = new Set(this.host.plan.config.scenarios.map((s) => s.exec?.trim() || 'default'));
    return [...fns];
  }

  private failStart(error: string): void {
    if (this.failedStart) return;
    this.failedStart = true;
    this.host.abort({ by: 'script', reason: `The k6 script failed to start: ${error}` });
  }

  /** Sends a call to the worker and waits for it to finish, interrupting it when the signal aborts. */
  private call(vu: ScriptVu, message: Record<string, unknown>, ctx: CallCtx, timeoutMs: number | null): Promise<Done & { timedOut?: boolean }> {
    return new Promise((resolve) => {
      let killTimer: NodeJS.Timeout | undefined;
      let deadline: NodeJS.Timeout | undefined;
      let timedOut = false;
      const stop = () => {
        if (vu.dead || killTimer) return;
        Atomics.store(vu.sync, 1, 1);
        Atomics.notify(vu.sync, 1);
        vu.worker.postMessage({ t: 'stop' });
        killTimer = setTimeout(() => {
          this.host.warnOnce('k6-killed', `${ctx.scenario}: a VU didn’t stop within ${STOP_GRACE_MS / 1000}s of being interrupted (a loop that never yields?), so its thread was terminated`);
          vu.kill();
        }, STOP_GRACE_MS);
      };
      const onAbort = () => stop();
      vu.ctx = ctx;
      vu.pending = (done) => {
        clearTimeout(killTimer);
        clearTimeout(deadline);
        ctx.signal.removeEventListener('abort', onAbort);
        vu.ctx = null;
        if (done.dirty && !vu.dead) {
          if (!done.interrupted) {
            this.host.warnOnce(
              'k6-dirty',
              `${ctx.scenario}: a call of the script ended with a promise that never settled, so its VU was restarted; await (or clear) everything the function starts`,
            );
          }
          vu.kill();
        }
        resolve(timedOut ? { ...done, timedOut } : done);
      };
      if (vu.dead) {
        vu.settle({ ok: false, interrupted: true, error: null, data: null, dirty: true });
        return;
      }
      if (timeoutMs !== null) {
        deadline = setTimeout(() => {
          timedOut = true;
          stop();
        }, timeoutMs);
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      Atomics.store(vu.sync, 1, 0);
      vu.worker.postMessage(message);
      if (ctx.signal.aborted) stop();
    });
  }

  // ------------------------------------------------------------ lifecycle

  /** Runs setup() when the script exports it. Returns false when the run should not continue. */
  async setup(signal: AbortSignal): Promise<boolean> {
    if (!this.program.hasSetup || this.program.runtime.noSetup) return true;
    this.host.hooks.log('Running setup()');
    const result = await this.runSpecial('setup', null, signal, this.program.runtime.setupTimeoutMs);
    if (result === 'unstarted') return false;
    if (result.timedOut) {
      this.setupFailed = true;
      this.host.abort({ by: 'script', reason: `setup() didn’t finish within ${Math.round(this.program.runtime.setupTimeoutMs / 1000)}s (setupTimeout)` });
      return false;
    }
    if (!result.ok || result.interrupted) {
      this.setupFailed = true;
      if (!signal.aborted) this.host.abort({ by: 'script', reason: `setup() failed: ${result.error ?? 'interrupted'}` });
      return false;
    }
    if (result.data && result.data.length > MAX_SETUP_DATA) {
      this.setupFailed = true;
      this.host.abort({ by: 'script', reason: `setup() returned ${(result.data.length / 1024 / 1024).toFixed(1)} MB of data; the limit is 5 MB` });
      return false;
    }
    this.setupData = result.data;
    return true;
  }

  /** Runs teardown(data) when the script exports it, also after an abort (then for at most 10 seconds). */
  async teardown(aborted: boolean): Promise<void> {
    if (!this.program.hasTeardown || this.program.runtime.noTeardown || this.failedStart || this.setupFailed) return;
    this.host.hooks.log('Running teardown()');
    const limit = aborted ? Math.min(ABORTED_TEARDOWN_MS, this.program.runtime.teardownTimeoutMs) : this.program.runtime.teardownTimeoutMs;
    const result = await this.runSpecial('teardown', this.setupData, new AbortController().signal, limit);
    if (result === 'unstarted') return;
    if (result.timedOut) this.host.hooks.log(`teardown() didn’t finish within ${Math.round(limit / 1000)}s and was stopped`, 'warn');
    else if (!result.ok && result.error) this.host.hooks.log(`teardown() failed: ${result.error}`, 'error');
  }

  /** Runs setup or teardown on a VU of its own (id 0) and then stops that VU. */
  private async runSpecial(fn: 'setup' | 'teardown', data: string | null, signal: AbortSignal, timeoutMs: number): Promise<(Done & { timedOut?: boolean }) | 'unstarted'> {
    const vu = this.spawn(0);
    this.special.add(vu);
    const agents = new VuAgents(Boolean(this.host.plan.config.options.insecureTls));
    try {
      if (!(await this.started(vu, signal, false))) return 'unstarted';
      const message: Record<string, unknown> = { t: 'run', fn, info: this.info(`${fn}()`, fn, 0) };
      if (fn === 'teardown') message.data = data;
      return await this.call(vu, message, { scenario: `${fn}()`, agents, signal }, timeoutMs);
    } finally {
      agents.destroy();
      vu.kill();
      this.special.delete(vu);
    }
  }

  private info(scenario: string, executor: string, iter: number, startTime = Date.now()) {
    return { iter, iterInTest: iter, scenario, executor, startTime };
  }

  /** One iteration of a scenario's exec function on the engine VU `vuRef`. */
  async iteration(scenario: Scenario, vuRef: { id: number; agents: VuAgents; iter: number }, signal: AbortSignal, startTime: number): Promise<ScriptOutcome> {
    let vu = this.vus.get(vuRef.id);
    if (!vu || vu.dead) {
      vu = this.spawn(vuRef.id);
      this.vus.set(vuRef.id, vu);
      if (!(await this.started(vu, signal))) return { interrupted: true, error: null };
    }
    if (!this.program.runtime.noCookiesReset) vu.jar.clear();
    const n = this.iterInTest.get(scenario.name) ?? 0;
    this.iterInTest.set(scenario.name, n + 1);
    const message: Record<string, unknown> = {
      t: 'run',
      fn: scenario.exec?.trim() || 'default',
      info: { iter: vuRef.iter, iterInTest: n, scenario: scenario.name, executor: scenario.executor.type, startTime },
    };
    if (!vu.dataSent) {
      message.data = this.setupData;
      vu.dataSent = true;
    }
    const done = await this.call(vu, message, { scenario: scenario.name, agents: vuRef.agents, signal }, null);
    if (done.interrupted) return { interrupted: true, error: null };
    return { interrupted: false, error: done.ok ? null : (done.error ?? 'The iteration failed') };
  }

  async dispose(): Promise<void> {
    const all = [...this.vus.values(), ...this.special];
    this.vus.clear();
    this.special.clear();
    await Promise.all(
      all.map(async (vu) => {
        vu.dead = true;
        vu.settle({ ok: false, interrupted: true, error: null, data: null, dirty: true });
        vu.port.close();
        await vu.worker.terminate().catch(() => 0);
      }),
    );
  }

  // ------------------------------------------------------------ worker messages

  private onMessage(vu: ScriptVu, m: { t: string } & Record<string, unknown>): void {
    switch (m.t) {
      case 'ready':
        vu.exports = Array.isArray(m.exports) ? (m.exports as string[]) : [];
        vu.markReady(typeof m.error === 'string' ? m.error : null);
        break;
      case 'req':
        void this.reply(vu, (ctx) => this.request(vu, ctx, JSON.parse(String(m.req)) as WireRequest));
        break;
      case 'batch':
        void this.reply(vu, (ctx) => this.batch(vu, ctx, JSON.parse(String(m.reqs)) as WireRequest[]));
        break;
      case 'jar':
        void this.reply(vu, async () => this.jarOp(vu, JSON.parse(String(m.op)) as Record<string, unknown>));
        break;
      case 'check':
        this.check(vu, String(m.name), Boolean(m.ok), String(m.step), String(m.group));
        break;
      case 'group':
        if (vu.ctx) this.stats.group(vu.ctx.scenario, String(m.path), Number(m.ms) || 0);
        break;
      case 'log':
        this.log(vu, String(m.level), String(m.text));
        break;
      case 'abort':
        this.host.abort({ by: 'script', reason: `The script called exec.test.abort(): ${String(m.reason)}` });
        break;
      case 'done':
        vu.settle({ ok: Boolean(m.ok), interrupted: Boolean(m.interrupted), error: typeof m.error === 'string' ? m.error : null, data: typeof m.data === 'string' ? m.data : null, dirty: Boolean(m.dirty) });
        break;
    }
  }

  /** Does the work for a blocked worker and wakes it with the JSON reply. */
  private async reply(vu: ScriptVu, work: (ctx: CallCtx) => Promise<unknown>): Promise<void> {
    const ctx = vu.ctx;
    let out: string;
    if (!ctx || ctx.signal.aborted) out = JSON.stringify({ interrupted: true });
    else {
      try {
        out = JSON.stringify(await work(ctx));
      } catch (err) {
        out = JSON.stringify(this.host.isInterrupted(err) || ctx.signal.aborted ? { interrupted: true } : { throw: err instanceof Error ? err.message : String(err) });
      }
    }
    if (vu.dead) return;
    vu.port.postMessage(out);
    Atomics.store(vu.sync, 0, 1);
    Atomics.notify(vu.sync, 0);
  }

  private stepFor(scenario: string, group: string, method: string, name: string): StepAgg {
    const key = `${scenario}\u0000${group}\u0000${method}\u0000${name}`;
    let agg = this.stepCache.get(key);
    if (agg) return agg;
    const count = this.stepCounts.get(scenario) ?? 0;
    if (count >= MAX_STEPS_PER_SCENARIO) {
      this.host.warnOnce(
        `k6-steps-${scenario}`,
        `${scenario}: more than ${MAX_STEPS_PER_SCENARIO} distinct request names, so the rest are counted as "(other URLs)". Name dynamic URLs with params.tags.name or http.url\`…\``,
      );
      agg = this.stats.step(scenario, '', 'k6-other', '(other URLs)', '*');
    } else {
      this.stepCounts.set(scenario, count + 1);
      agg = this.stats.step(scenario, group, `k6-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}`, name, method);
    }
    this.stepCache.set(key, agg);
    return agg;
  }

  private async request(vu: ScriptVu, ctx: CallCtx, req: WireRequest): Promise<WireResponse> {
    let url: URL;
    try {
      url = this.host.resolveUrl(req.url);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.host.warnOnce(`k6-url-${message}`, `${ctx.scenario}: ${message}`);
      return { step: '', status: 0, statusText: '', proto: '', url: req.url, remoteIp: '', remotePort: 0, headers: {}, cookies: {}, timings: {}, error: message, errorCode: 1020, body: null, binary: false };
    }
    const headers: Record<string, string> = { 'user-agent': this.host.userAgent, accept: '*/*', 'x-opsvorn-loadtest': this.host.plan.runId, ...req.headers };
    if (req.auth && req.auth !== 'basic') throw new Error(`params.auth "${req.auth}" isn’t supported (only basic, with the credentials in the URL)`);
    if (url.username || url.password) {
      headers.authorization ??= `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`;
      url.username = '';
      url.password = '';
    }
    const name = req.name ?? `${url.origin}${url.pathname}`;
    const agg = this.stepFor(ctx.scenario, req.group, req.method, name);
    const expected: Array<[number, number]> = req.expected === null ? [[200, 399]] : req.expected.length ? req.expected : [[100, 999]];
    const options = this.host.plan.config.options;
    const { result, finalUrl } = await this.host.exchange({
      method: req.method,
      url,
      headers,
      body: req.body === null ? undefined : Buffer.from(req.body, req.binary ? 'latin1' : 'utf8'),
      timeoutMs: req.timeout ?? options.httpTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRedirects: Math.max(0, req.redirects ?? options.maxRedirects ?? 10),
      agents: ctx.agents,
      jar: vu.jar,
      signal: ctx.signal,
      keepBody: req.responseType === 'none' ? ERROR_BODY_BYTES : KEEP_BODY_BYTES,
      expected,
      expectedLabel: req.expected === null ? '200-399' : expected.map(([lo, hi]) => (lo === hi ? String(lo) : `${lo}-${hi}`)).join(','),
      agg,
      stepName: agg.name,
    });
    const t = result.timings;
    return {
      step: agg.id,
      status: result.status,
      statusText: result.status ? `${result.status} ${STATUS_CODES[result.status] ?? ''}`.trim() : '',
      proto: result.status ? 'HTTP/1.1' : '',
      url: finalUrl.href,
      remoteIp: '',
      remotePort: 0,
      headers: canonicalHeaders(result.headers),
      cookies: responseCookies(result.headers['set-cookie']),
      timings: { duration: t.duration, blocked: t.blocked, connecting: t.connecting, tls_handshaking: t.tls, sending: t.sending, waiting: t.waiting, receiving: t.receiving },
      error: result.error?.message ?? '',
      errorCode: errorCode(result),
      body: req.responseType === 'none' || !result.status ? null : req.responseType === 'binary' ? bodyBytes(result).toString('latin1') : bodyText(result),
      binary: req.responseType === 'binary',
    };
  }

  private async batch(vu: ScriptVu, ctx: CallCtx, reqs: WireRequest[]): Promise<{ responses: WireResponse[] } | { interrupted: true }> {
    const responses = await mapLimit(reqs, BATCH_PARALLEL, (r) => this.request(vu, ctx, r));
    if (responses.some((r) => 'interrupted' in r)) return { interrupted: true };
    return { responses };
  }

  private jarOp(vu: ScriptVu, op: Record<string, unknown>): { value: unknown } {
    let url: URL;
    try {
      url = this.host.resolveUrl(String(op.url));
    } catch (err) {
      throw new Error(`Cookie jar: ${err instanceof Error ? err.message : String(err)}`);
    }
    switch (op.op) {
      case 'get': {
        const out: Record<string, string[]> = {};
        for (const c of vu.jar.matching(url)) (out[c.name] ??= []).push(c.value);
        return { value: out };
      }
      case 'set': {
        const o = (op.opts ?? {}) as Record<string, unknown>;
        let header = `${String(op.name)}=${String(op.value)}`;
        if (o.domain) header += `; Domain=${String(o.domain)}`;
        header += `; Path=${o.path ? String(o.path) : '/'}`;
        if (typeof o.max_age === 'number') header += `; Max-Age=${o.max_age}`;
        if (o.expires) header += `; Expires=${new Date(String(o.expires)).toUTCString()}`;
        if (o.secure) header += '; Secure';
        vu.jar.set(header, url);
        return { value: null };
      }
      case 'delete':
        vu.jar.remove(url, String(op.name));
        return { value: null };
      case 'clear':
        vu.jar.remove(url);
        return { value: null };
    }
    throw new Error(`Unknown cookie jar operation "${String(op.op)}"`);
  }

  private check(vu: ScriptVu, name: string, ok: boolean, stepId: string, group: string): void {
    const scenario = vu.ctx?.scenario;
    if (!scenario) return;
    const agg = (stepId && this.stats.steps.get(RunStats.stepKey(scenario, stepId))) || this.stats.step(scenario, group, 'k6-checks', '(script checks)', 'CHECK');
    this.stats.check(agg, name, ok);
    if (!ok) this.stats.error('check', agg.name, { at: Date.now(), method: agg.method, url: '', status: null, message: `Check failed: ${name}` });
  }

  private log(vu: ScriptVu, level: string, text: string): void {
    if (this.logLines >= MAX_LOG_LINES) {
      if (this.logLines === MAX_LOG_LINES) {
        this.logLines++;
        this.host.hooks.log(`The script logged more than ${MAX_LOG_LINES} lines; the rest of its console output is dropped`, 'warn');
      }
      return;
    }
    this.logLines++;
    let line = text;
    for (const secret of this.redact) line = line.split(secret).join('••••');
    this.host.hooks.log(`[VU ${vu.id}] ${line}`, level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info');
  }
}
