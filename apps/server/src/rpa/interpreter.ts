// Executes a bot definition: walks its steps, evaluates expressions, drives the browser through a
// Driver and reports every step, log line and side effect as progress updates. Runs wherever the
// task runs (inside Vigil or on a private location's runner), so it never touches the database:
// side effects (notifications, metrics, events, dataset writes) travel as `effect` updates that the
// engine applies on the server.
import { randomBytes } from 'node:crypto';
import {
  RPA_LIMITS,
  coerceCell,
  coerceRow,
  findStep,
  resolveInputs,
  stepDef,
  stepTitle,
  type RpaBlockName,
  type RpaInputDef,
  type RpaSelector,
  type RpaStep,
  type RpaStepStatus,
  type RpaTarget,
} from '../shared/rpa';
import { guardedFetch } from '../lib/outbound';
import { ExprError } from '../shared/rpa-expr';
import type { Driver } from './driver';
import { VaultScope, evalExpression, looseEquals, renderTemplate, renderText, runJsonPath, toText, truthy, type EvalEnv, type Scope, type VaultEntryData } from './expr';
import type { RpaDecision, RpaEffect, RpaPageSnapshot, RpaPauseInfo, RpaPayloadBot, RpaProgress, RpaStepUpdate, RpaTaskPayload, RpaTaskResult } from './protocol';
import { regex } from './regex-sandbox';
import { MASK, Masker } from './secrets';

// ------------------------------------------------------------------ control flow

/** A `stop` step: ends the run with its status. */
class StopSignal {
  constructor(
    readonly status: 'succeeded' | 'failed',
    readonly message: string,
    readonly stepId: string,
  ) {}
}

/** An approval step: the run pauses until someone decides. */
class PauseSignal {
  constructor(readonly info: RpaPauseInfo) {}
}

/** Debug runs stop before the chosen step. */
class DebugStop {
  constructor(readonly stepId: string, readonly label: string) {}
}

class Aborted {
  constructor(readonly message: string) {}
}

/** A step failed; carries the innermost failing step. */
export class StepError extends Error {
  constructor(
    message: string,
    readonly stepId: string,
    readonly label: string,
  ) {
    super(message);
  }
}

const isSignal = (e: unknown): e is StopSignal | PauseSignal | DebugStop | Aborted => e instanceof StopSignal || e instanceof PauseSignal || e instanceof DebugStop || e instanceof Aborted;

const newSpanId = () => randomBytes(8).toString('hex');

function errText(err: unknown): string {
  if (err instanceof ExprError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

function jsonSize(v: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(v) ?? '');
  } catch {
    return Infinity;
  }
}

/** "90 min", "8 hours", "3 days". */
function minutesText(m: number): string {
  if (m >= 2880 && m % 1440 === 0) return `${m / 1440} days`;
  if (m % 60 === 0) return m === 60 ? '1 hour' : `${m / 60} hours`;
  return `${m} min`;
}

/** JSON-safe copy (drops functions, vault scopes become their labels). */
function plain<T>(v: T): T {
  if (v === undefined) return null as T;
  return JSON.parse(JSON.stringify(v)) as T;
}

function preview(v: unknown, max = 2_000): unknown {
  const s = JSON.stringify(v);
  if (s === undefined) return null;
  if (s.length <= max) return JSON.parse(s);
  return `${s.slice(0, max)}… (${Math.round(s.length / 1024)} KB)`;
}

const num = (v: unknown, fallback: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
};

export interface InterpreterOptions {
  payload: RpaTaskPayload;
  /** Starts (once) and returns the browser; only called for browser steps. */
  browser(): Promise<Driver>;
  signal: AbortSignal;
  emit(update: RpaProgress): void;
  now?(): number;
  fetch?: typeof fetch;
}

interface Frame {
  bot: RpaPayloadBot;
  vars: Record<string, unknown>;
  inputs: Record<string, unknown>;
  outputs: Record<string, unknown>;
  vault: VaultScope;
  /** Step id prefix inside sub-bots ("outer/"). */
  prefix: string;
  /** Sub-bot nesting level. */
  level: number;
  /** JSON size of each variable, to enforce the limits without re-measuring everything. */
  sizes: Map<string, number>;
  total: number;
}

interface Pos {
  depth: number;
  iteration: number | null;
  parentSpanId: string;
}

interface StepResult {
  detail?: Record<string, unknown>;
  matched?: { strategy?: number; by?: string; count?: number } | null;
  screenshot?: string | null;
  status?: RpaStepStatus;
}

const LIMITS = {
  maxLogs: 2_000,
  maxScreenshots: 300,
  maxScreenshotBytes: 40 * 1024 * 1024,
  maxNotifications: 20,
  maxMetrics: 1_000,
  maxEvents: 100,
  maxHttpBody: 2 * 1024 * 1024,
  maxVarsPreview: 64 * 1024,
};

export class BotInterpreter {
  readonly #p: RpaTaskPayload;
  readonly #opts: InterpreterOptions;
  readonly #masker = new Masker();
  readonly #env: EvalEnv;
  readonly #signal: AbortSignal;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #driver: Driver | null = null;
  #seq = 0;
  #records = 0;
  #steps = 0;
  #logs = 0;
  #shots = 0;
  #shotBytes = 0;
  #effects = { notify: 0, metric: 0, event: 0, datasetWrite: 0 };
  #files: Array<{ name: string; mime: string; data: Buffer }> = [];
  #fileBytes = 0;
  #datasets: RpaTaskPayload['datasets'];
  #usedVault = new Set<string>();
  #vaultScopes: VaultScope[] = [];
  readonly #startedAt: number;

  constructor(opts: InterpreterOptions) {
    this.#opts = opts;
    this.#p = opts.payload;
    this.#signal = opts.signal;
    this.#fetch = opts.fetch ?? guardedFetch;
    this.#now = opts.now ?? Date.now;
    this.#env = { now: () => this.#now(), onSecret: (v) => this.#masker.add(v) };
    this.#datasets = structuredClone(this.#p.datasets ?? {});
    this.#startedAt = this.#now();
    for (const entry of Object.values(this.#p.vault ?? {})) for (const v of Object.values(entry.fields ?? {})) this.#masker.add(v);
  }

  // ---------------------------------------------------------------- public

  async run(): Promise<RpaTaskResult> {
    const p = this.#p;
    const root = this.#frame(p.bot, p.inputs ?? {}, '', 0);
    let status: RpaTaskResult['status'] = 'succeeded';
    let message: string | null = null;
    let error: string | null = null;
    let errorStepId: string | null = null;
    let pause: RpaPauseInfo | null = null;
    try {
      if (p.resume) await this.#resume(root);
      else await this.#runList(p.bot.definition.steps, root, { depth: 0, iteration: null, parentSpanId: p.rootSpanId });
      if (p.debug?.untilStepId) message = 'Debug run finished (the step to stop at was not reached)';
    } catch (err) {
      if (err instanceof StopSignal) {
        status = err.status;
        message = err.message || (err.status === 'succeeded' ? 'Stopped by a stop step' : 'Failed by a stop step');
        if (err.status === 'failed') {
          error = message;
          errorStepId = err.stepId;
        }
      } else if (err instanceof PauseSignal) {
        status = 'paused';
        pause = err.info;
        message = `Waiting for approval: ${err.info.title}`;
      } else if (err instanceof DebugStop) {
        message = `Debug run stopped before "${err.label}"`;
      } else if (err instanceof Aborted) {
        status = 'cancelled';
        message = err.message;
        error = err.message;
      } else if (err instanceof StepError) {
        status = 'failed';
        error = err.message;
        errorStepId = err.stepId;
        message = `Failed at "${err.label}": ${err.message}`;
      } else {
        status = 'failed';
        error = this.#mask(errText(err));
        message = error;
      }
    }
    for (const scope of this.#vaultScopes) for (const name of scope.used) this.#usedVault.add(name);
    const snapshot = p.debug?.snapshot && status !== 'cancelled' && status !== 'paused' ? await this.#snapshot(p.debug.snapshot.url) : null;
    const outputs = this.#masker.maskDeep(plain(root.outputs));
    return {
      status,
      message: message && this.#mask(message),
      error: error && this.#mask(error),
      errorStepId,
      outputs: jsonSize(outputs) > RPA_LIMITS.maxOutputBytes ? { _truncated: `Outputs are larger than ${RPA_LIMITS.maxOutputBytes / 1024} KB` } : outputs,
      vars: this.#varsPreview(root.vars),
      files: this.#files.map((f) => ({ name: f.name, mime: f.mime, data: f.data.toString('base64') })),
      steps: this.#steps,
      usedVault: [...this.#usedVault].sort(),
      pause,
      snapshot,
    };
  }

  /** The element picker: inspects the page the run ended on (or opens `url` when no step opened one). */
  async #snapshot(url: string | null): Promise<RpaPageSnapshot | null> {
    try {
      if (!this.#driver) {
        if (!url) {
          this.#log('warn', 'No page to inspect: no step opened one and the picker has no URL');
          return null;
        }
        if (!/^https?:\/\//i.test(url)) throw new Error(`"${url}" is not an http(s) URL`);
        const d = await this.#browser();
        await d.call('goto', { url, waitUntil: 'load' }, 30_000);
      }
      const s = await this.#driver!.call<{ url: string | null; title: string | null; width: number; height: number; image: string | null; elements: RpaPageSnapshot['elements'] }>('snapshot', { limit: 400 }, 45_000);
      const { image, ...rest } = s;
      const masked = this.#masker.maskDeep(rest);
      return { url: masked.url ?? '', title: masked.title ?? '', width: masked.width, height: masked.height, image, elements: masked.elements ?? [] };
    } catch (err) {
      this.#log('warn', `Could not inspect the page: ${errText(err)}`);
      return null;
    }
  }

  // ---------------------------------------------------------------- frames and scope

  #frame(bot: RpaPayloadBot, inputs: Record<string, unknown>, prefix: string, level: number): Frame {
    const allowed = this.#p.vaultAccess?.[bot.id];
    const entries: Record<string, VaultEntryData> = {};
    for (const [name, entry] of Object.entries(this.#p.vault ?? {})) if (!allowed || allowed.includes(name)) entries[name] = entry;
    const vault = new VaultScope(entries, this.#env);
    this.#vaultScopes.push(vault);
    const values: Record<string, unknown> = {};
    for (const def of bot.definition.inputs ?? []) {
      const v = inputs[def.name];
      if (def.type === 'secret' && typeof v === 'string' && v) {
        try {
          values[def.name] = vault.get(v, 0);
        } catch {
          values[def.name] = null;
        }
      } else if (def.type === 'dataset' && typeof v === 'string' && v) {
        values[def.name] = structuredClone(this.#datasets[v]?.rows ?? []);
      } else values[def.name] = v ?? null;
    }
    return { bot, vars: {}, inputs: values, outputs: {}, vault, prefix, level, sizes: new Map(), total: 0 };
  }

  #scope(f: Frame): Scope {
    const p = this.#p;
    return {
      ...f.vars,
      inputs: f.inputs,
      vault: f.vault,
      outputs: f.outputs,
      env: p.env ?? {},
      run: { id: p.runId, number: p.number, attempt: p.attempt, trigger: p.trigger, segment: p.segment, startedAt: new Date(this.#startedAt).toISOString(), traceId: p.traceId },
      bot: { id: f.bot.id, name: f.bot.name, slug: f.bot.slug, version: f.bot.version },
    };
  }

  #expr(src: unknown, f: Frame, field: string): unknown {
    if (typeof src === 'number' || typeof src === 'boolean') return src;
    if (src === undefined || src === null || src === '') return null;
    try {
      return evalExpression(String(src), this.#scope(f), this.#env);
    } catch (err) {
      throw new Error(`${field}: ${errText(err)}`);
    }
  }

  #text(src: unknown, f: Frame, field: string): string {
    try {
      return renderText(src, this.#scope(f), this.#env);
    } catch (err) {
      throw new Error(`${field}: ${errText(err)}`);
    }
  }

  #value(src: unknown, f: Frame, field: string): unknown {
    if (typeof src !== 'string') return src ?? null;
    try {
      return renderTemplate(src, this.#scope(f), this.#env);
    } catch (err) {
      throw new Error(`${field}: ${errText(err)}`);
    }
  }

  #target(raw: unknown, f: Frame, field = 'Element'): RpaTarget {
    const t = raw as RpaTarget | undefined;
    if (!t || !Array.isArray(t.selectors) || !t.selectors.length) throw new Error(`${field}: no selector`);
    const selectors: RpaSelector[] = t.selectors.map((s) => ({ ...s, value: this.#text(s.value ?? '', f, field) }));
    return { selectors, nth: t.nth, description: t.description ? this.#text(t.description, f, field) : undefined };
  }

  #setVar(f: Frame, name: unknown, value: unknown): void {
    if (typeof name !== 'string' || !name) return;
    const size = jsonSize(value);
    if (size > RPA_LIMITS.maxVarBytes) throw new Error(`The value for "${name}" is ${Math.round(size / 1024)} KB; variables are limited to ${RPA_LIMITS.maxVarBytes / 1024 / 1024} MB`);
    const total = f.total - (f.sizes.get(name) ?? 0) + size;
    if (total > RPA_LIMITS.maxVarsBytes) throw new Error(`Variables would be larger than ${RPA_LIMITS.maxVarsBytes / 1024 / 1024} MB in total`);
    f.vars[name] = value;
    f.sizes.set(name, size);
    f.total = total;
  }

  #mask(s: string): string {
    return this.#masker.mask(s);
  }

  #varsPreview(vars: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    let total = 0;
    for (const [k, v] of Object.entries(vars)) {
      const pv = this.#masker.maskDeep(preview(v));
      total += jsonSize(pv);
      if (total > LIMITS.maxVarsPreview) {
        out._more = 'More variables are not shown';
        break;
      }
      out[k] = pv;
    }
    return out;
  }

  // ---------------------------------------------------------------- reporting

  #emit(update: RpaProgress): void {
    this.#opts.emit(update);
  }

  #log(level: 'info' | 'warn' | 'error', message: string, seq: number | null = null, spanId: string | null = null): void {
    this.#logs++;
    if (this.#logs > LIMITS.maxLogs) {
      if (this.#logs === LIMITS.maxLogs + 1) this.#emit({ t: 'log', at: this.#now(), level: 'warn', message: `Log limit of ${LIMITS.maxLogs} lines reached; further lines are dropped`, seq, spanId });
      return;
    }
    this.#emit({ t: 'log', at: this.#now(), level, message: this.#mask(message).slice(0, 4000), seq, spanId });
  }

  #effect(effect: RpaEffect, seq: number): void {
    const key = effect.kind;
    const max = key === 'notify' ? LIMITS.maxNotifications : key === 'metric' ? LIMITS.maxMetrics : key === 'event' ? LIMITS.maxEvents : RPA_LIMITS.maxDatasetRowsInRun;
    if (this.#effects[key] >= max) throw new Error(`A run may send at most ${max} ${key === 'datasetWrite' ? 'dataset writes' : `${key}s`}`);
    this.#effects[key]++;
    this.#emit({ t: 'effect', at: this.#now(), seq, effect: this.#masker.maskDeep(effect) });
  }

  /** Failure and approval screenshots (`force`) get a little extra room past the limits. */
  #shotAllowed(force: boolean): boolean {
    const extra = force ? 1.25 : 1;
    return this.#shots < LIMITS.maxScreenshots * extra && this.#shotBytes < LIMITS.maxScreenshotBytes * extra;
  }

  #countShot(img: string | null | undefined): string | null {
    if (!img) return null;
    this.#shots++;
    this.#shotBytes += img.length;
    return img;
  }

  async #screenshot(force = false): Promise<string | null> {
    if (!this.#driver || !this.#shotAllowed(force)) return null;
    try {
      const r = await this.#driver.call<{ image: string | null }>('screenshot', { fullPage: false }, 10_000);
      return this.#countShot(r.image);
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- execution

  #checkAbort(): void {
    if (this.#signal.aborted) {
      const r = this.#signal.reason;
      throw new Aborted(r instanceof Error ? r.message : 'Cancelled');
    }
  }

  async #browser(): Promise<Driver> {
    if (!this.#driver) {
      this.#checkAbort();
      this.#log('info', 'Starting the browser');
      this.#driver = await this.#opts.browser();
    }
    return this.#driver;
  }

  async #sleep(ms: number): Promise<void> {
    if (ms <= 0) return;
    this.#checkAbort();
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.#signal.removeEventListener('abort', done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.#signal.addEventListener('abort', done, { once: true });
    });
    this.#checkAbort();
  }

  async #runList(steps: RpaStep[] | undefined, f: Frame, pos: Pos): Promise<void> {
    for (const step of steps ?? []) await this.#runStep(step, f, pos);
  }

  #timeout(step: RpaStep): number {
    const t = step.timeoutMs ?? this.#p.settings.stepTimeoutMs ?? 15_000;
    return Math.max(500, Math.min(600_000, t));
  }

  async #runStep(step: RpaStep, f: Frame, pos: Pos): Promise<void> {
    if (step.disabled) return;
    this.#checkAbort();
    const id = `${f.prefix}${step.id}`;
    const label = stepTitle(step);
    if (this.#p.debug?.untilStepId && this.#p.debug.untilStepId === id) throw new DebugStop(id, label);
    const seq = ++this.#seq;
    const spanId = newSpanId();
    const startedAt = this.#now();
    this.#steps++;
    const record = this.#records < RPA_LIMITS.maxStepRecords;
    if (record) this.#records++;
    const base: Omit<RpaStepUpdate, 'status' | 'durationMs' | 'detail' | 'error' | 'screenshot' | 'strategy' | 'strategyBy'> = {
      t: 'step',
      seq,
      stepId: id,
      label,
      type: step.type,
      depth: pos.depth,
      iteration: pos.iteration,
      startedAt,
      spanId,
      parentSpanId: pos.parentSpanId,
    };
    const runningTimer = record
      ? setTimeout(() => {
          this.#emit({ ...base, status: 'running', durationMs: null, detail: {}, error: null, screenshot: null, strategy: null, strategyBy: null });
        }, 400)
      : null;
    const finish = (status: RpaStepStatus, res: StepResult, error: string | null) => {
      if (runningTimer) clearTimeout(runningTimer);
      if (!record && status !== 'failed' && status !== 'warning') return;
      if (!record) this.#records++;
      const m = res.matched;
      this.#emit({
        ...base,
        status,
        durationMs: Math.max(0, this.#now() - startedAt),
        detail: this.#masker.maskDeep(res.detail ?? {}),
        error: error && this.#mask(error),
        screenshot: res.screenshot ?? null,
        strategy: typeof m?.strategy === 'number' ? m.strategy : null,
        strategyBy: m?.by ?? null,
      });
    };
    const isBrowser = !!stepDef(step.type)?.browser;
    try {
      const res = await this.#exec(step, f, pos, { id, seq, spanId, label });
      if (res.matched && typeof res.matched.strategy === 'number' && res.matched.strategy > 0) {
        const t = step.args.target as RpaTarget | undefined;
        const first = t?.selectors?.[0];
        this.#log('warn', `"${label}": the preferred selector${first ? ` (${first.by})` : ''} no longer matches; used fallback #${res.matched.strategy + 1} (${res.matched.by}). Update the step so it keeps working.`, seq, spanId);
      }
      if (isBrowser && step.type !== 'screenshot' && !res.screenshot && (this.#p.settings.screenshots === 'steps' || this.#p.debug)) res.screenshot = await this.#screenshot();
      finish(res.status ?? 'succeeded', res, null);
    } catch (err) {
      if (err instanceof PauseSignal || err instanceof DebugStop || err instanceof StopSignal) {
        finish(err instanceof StopSignal && err.status === 'failed' ? 'failed' : 'succeeded', { detail: err instanceof PauseSignal ? { paused: true, approval: err.info.title } : err instanceof StopSignal ? { message: err.message, status: err.status } : { debugStop: true } }, err instanceof StopSignal && err.status === 'failed' ? err.message : null);
        throw err;
      }
      if (err instanceof Aborted || this.#signal.aborted) {
        finish('failed', {}, 'Cancelled');
        throw err instanceof Aborted ? err : new Aborted(this.#signal.reason instanceof Error ? this.#signal.reason.message : 'Cancelled');
      }
      const inner = err instanceof StepError ? err : null;
      const msg = this.#mask(errText(err));
      let shot: string | null = null;
      if (!inner && this.#driver && this.#p.settings.screenshots !== 'off') shot = await this.#screenshot(true);
      if (step.onError === 'continue') {
        finish('warning', { detail: { continued: true }, screenshot: shot }, msg);
        this.#log('warn', `"${label}" failed and the run continues: ${msg}`, seq, spanId);
        return;
      }
      finish('failed', { screenshot: shot }, inner ? `Failed at "${inner.label}"` : msg);
      if (!inner) this.#log('error', `"${label}" failed: ${msg}`, seq, spanId);
      throw inner ?? new StepError(msg, id, label);
    }
  }

  async #exec(step: RpaStep, f: Frame, pos: Pos, me: { id: string; seq: number; spanId: string; label: string }): Promise<StepResult> {
    const a = step.args ?? {};
    const timeout = this.#timeout(step);
    const inner: Pos = { depth: pos.depth + 1, iteration: pos.iteration, parentSpanId: me.spanId };
    switch (step.type) {
      // ------------------------------------------------ browser
      case 'goto': {
        const url = this.#text(a.url, f, 'URL').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error(`"${url}" is not an http(s) URL`);
        const d = await this.#browser();
        const r = await d.call<{ url: string; title: string; status: number | null }>('goto', { url, waitUntil: a.waitUntil ?? 'load' }, timeout);
        return { detail: { url: r.url, title: r.title, status: r.status } };
      }
      case 'click':
      case 'dblclick':
      case 'hover':
      case 'check':
      case 'uncheck': {
        const target = this.#target(a.target, f);
        const d = await this.#browser();
        const r = await d.call('action', { target, action: step.type, args: { button: a.button } }, timeout);
        return { matched: r, detail: { element: target.description ?? null } };
      }
      case 'fill':
      case 'type':
      case 'select': {
        const target = this.#target(a.target, f, 'Field');
        const key = step.type === 'type' ? 'text' : 'value';
        const value = this.#text(a[key], f, step.type === 'type' ? 'Text' : 'Value');
        const d = await this.#browser();
        const r = await d.call('action', { target, action: step.type, args: { [key]: value, delayMs: a.delayMs } }, timeout + (step.type === 'type' ? value.length * num(a.delayMs, 50) : 0));
        return { matched: r, detail: { element: target.description ?? null, value: this.#mask(value) } };
      }
      case 'press': {
        const key = String(a.key ?? '').trim();
        if (!key) throw new Error('Key is required');
        const d = await this.#browser();
        if (a.target && (a.target as RpaTarget).selectors?.length) {
          const target = this.#target(a.target, f);
          return { matched: await d.call('action', { target, action: 'press', args: { key } }, timeout), detail: { key } };
        }
        await d.call('press', { key }, timeout);
        return { detail: { key } };
      }
      case 'scroll': {
        const mode = String(a.mode ?? 'into-view');
        const d = await this.#browser();
        if (mode === 'into-view') {
          const target = this.#target(a.target, f);
          return { matched: await d.call('action', { target, action: 'scrollIntoView' }, timeout), detail: { mode } };
        }
        await d.call('scroll', { mode, y: num(a.y, 600) }, timeout);
        return { detail: { mode } };
      }
      case 'upload': {
        const target = this.#target(a.target, f, 'File input');
        const name = this.#text(a.file, f, 'File name').trim();
        const source = String(a.source ?? 'download');
        let file: { name: string; mime: string; data: Buffer } | undefined;
        if (source === 'asset') {
          const asset = (this.#p.assets ?? []).find((x) => x.name === name);
          if (asset) file = { name: asset.name, mime: asset.mime, data: Buffer.from(asset.data, 'base64') };
        } else file = [...this.#files].reverse().find((x) => x.name === name);
        if (!file) throw new Error(source === 'asset' ? `The bot has no asset named "${name}"` : `No file named "${name}" was downloaded in this run`);
        const d = await this.#browser();
        const r = await d.call('action', { target, action: 'upload', args: { name: file.name, mime: file.mime, data: file.data } }, timeout);
        return { matched: r, detail: { file: file.name, size: file.data.length, source } };
      }
      case 'download': {
        const target = this.#target(a.target, f, 'Download link');
        const saveAs = a.saveAs ? this.#text(a.saveAs, f, 'File name').trim().replace(/[\\/]/g, '_') : '';
        const d = await this.#browser();
        const r = await d.call<{ file: { name: string; mime: string; data: Uint8Array }; strategy?: number; by?: string; count?: number }>('action', { target, action: 'download', args: { saveAs: saveAs || undefined } }, Math.max(timeout, 30_000));
        const data = Buffer.from(r.file.data);
        if (this.#fileBytes + data.length > RPA_LIMITS.maxDownloadBytes) throw new Error(`Downloads are limited to ${RPA_LIMITS.maxDownloadBytes / 1024 / 1024} MB per run`);
        let name = r.file.name || 'download';
        const taken = new Set(this.#files.map((x) => x.name));
        if (taken.has(name)) {
          const dot = name.lastIndexOf('.');
          const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
          let i = 2;
          while (taken.has(`${stem} (${i})${ext}`)) i++;
          name = `${stem} (${i})${ext}`;
        }
        this.#files.push({ name, mime: r.file.mime, data });
        this.#fileBytes += data.length;
        this.#setVar(f, a.var, name);
        return { matched: r, detail: { file: name, size: data.length, mime: r.file.mime } };
      }
      case 'waitFor': {
        const mode = String(a.mode ?? 'element');
        const d = await this.#browser();
        if (mode === 'element' || mode === 'hidden') {
          const target = this.#target(a.target, f);
          return { matched: await d.call('waitFor', { mode, target }, timeout), detail: { mode, element: target.description ?? null } };
        }
        if (mode === 'text') {
          const text = this.#text(a.text, f, 'Text');
          if (!text) throw new Error('Text is required');
          await d.call('waitFor', { mode, text }, timeout);
          return { detail: { mode, text } };
        }
        if (mode === 'url') {
          const url = this.#text(a.url, f, 'URL');
          const r = await d.call<{ url: string }>('waitFor', { mode, url }, timeout);
          return { detail: { mode, url: r.url } };
        }
        await d.call('waitFor', { mode: 'networkidle' }, timeout);
        return { detail: { mode } };
      }
      case 'switchTab': {
        const which = String(a.which ?? 'latest');
        const value = which === 'index' || which === 'url' || which === 'title' ? this.#text(a.value, f, 'Position or text') : undefined;
        const d = await this.#browser();
        const r = await d.call<{ url: string | null; title: string | null; tabs: number }>('switchTab', { which, value }, timeout);
        return { detail: { which, url: r.url, title: r.title, tabs: r.tabs } };
      }
      case 'switchFrame': {
        const which = String(a.which ?? 'selector');
        const d = await this.#browser();
        const args: Record<string, unknown> = { which };
        if (which === 'selector') args.target = this.#target(a.target, f, 'Iframe');
        if (which === 'name' || which === 'url') args.value = this.#text(a.value, f, 'Name or URL');
        const r = await d.call<{ frame: string | null }>('switchFrame', args, timeout);
        return { detail: { which, frame: r.frame } };
      }
      case 'dialog': {
        const action = a.action === 'dismiss' ? 'dismiss' : 'accept';
        const d = await this.#browser();
        const r = await d.call<{ dialogs: unknown[] }>('dialog', { action, promptText: action === 'accept' ? this.#text(a.promptText ?? '', f, 'Prompt answer') : '' }, timeout);
        return { detail: { action, recent: r.dialogs } };
      }
      case 'screenshot': {
        const d = await this.#browser();
        const target = a.target && (a.target as RpaTarget).selectors?.length ? this.#target(a.target, f) : null;
        const r = await d.call<{ image: string | null }>('screenshot', { fullPage: !!a.fullPage, target }, timeout);
        return { screenshot: this.#countShot(r.image), detail: { fullPage: !!a.fullPage } };
      }
      case 'viewport': {
        const d = await this.#browser();
        const width = num(this.#value(a.width, f, 'Width'), 1280);
        const height = num(this.#value(a.height, f, 'Height'), 800);
        await d.call('viewport', { width, height }, timeout);
        return { detail: { width, height } };
      }
      case 'evaluate': {
        const code = String(a.code ?? '');
        if (!code.trim()) throw new Error('JavaScript is required');
        const d = await this.#browser();
        const r = await d.call<{ value: unknown }>('evaluate', { code, vars: plain(f.vars) }, timeout);
        this.#setVar(f, a.var, r.value ?? null);
        return { detail: { result: preview(r.value, 500) } };
      }
      // ------------------------------------------------ data
      case 'extract': {
        const target = this.#target(a.target, f);
        const what = String(a.what ?? 'text');
        const d = await this.#browser();
        const r = await d.call<{ value: unknown; strategy?: number; by?: string; count?: number }>('extract', { target, what, attribute: a.attribute, all: !!a.all }, timeout);
        this.#setVar(f, a.var, r.value ?? null);
        return { matched: r.by ? r : null, detail: { what, value: preview(r.value, 500), matches: r.count ?? null } };
      }
      case 'extractTable': {
        const target = this.#target(a.target, f, 'Table');
        const d = await this.#browser();
        const r = await d.call<{ value: Array<Record<string, unknown>>; strategy?: number; by?: string }>('extractTable', { target, rowSelector: a.rowSelector || '' }, timeout);
        const rows = Array.isArray(r.value) ? r.value : [];
        this.#setVar(f, a.var, rows);
        return { matched: r, detail: { rows: rows.length, columns: rows[0] ? Object.keys(rows[0]) : [], sample: preview(rows.slice(0, 3), 800) } };
      }
      case 'regex': {
        const input = toText(this.#expr(a.input, f, 'Input'));
        const pattern = String(a.pattern ?? '');
        if (!pattern) throw new Error('Pattern is required');
        const flags = String(a.flags ?? '');
        const group = a.group === undefined || a.group === null || a.group === '' ? 1 : (a.group as number | string);
        const value = a.all ? regex.all(pattern, flags, input, group) : regex.get(pattern, flags, input, group);
        this.#setVar(f, a.var, value);
        return { detail: { value: preview(value, 500) } };
      }
      case 'jsonPath': {
        const input = this.#expr(a.input, f, 'Input');
        const path = String(a.path ?? '');
        if (!path) throw new Error('JSONPath is required');
        const all = runJsonPath(input, path);
        const value = a.first ? (all[0] ?? null) : all;
        this.#setVar(f, a.var, value);
        return { detail: { matches: all.length, value: preview(value, 500) } };
      }
      case 'set': {
        const value = this.#expr(a.value, f, 'Value');
        this.#setVar(f, a.var, value);
        return { detail: { var: a.var, value: preview(value, 500) } };
      }
      case 'output': {
        const name = String(a.name ?? '').trim();
        if (!name) throw new Error('Output is required');
        const value = this.#expr(a.value, f, 'Value');
        f.outputs[name] = plain(value);
        if (jsonSize(f.outputs) > RPA_LIMITS.maxOutputBytes) throw new Error(`Outputs are limited to ${RPA_LIMITS.maxOutputBytes / 1024} KB`);
        return { detail: { name, value: preview(value, 500) } };
      }
      case 'log': {
        const message = this.#text(a.message, f, 'Message');
        const level = a.level === 'warn' || a.level === 'error' ? a.level : 'info';
        this.#log(level, message, me.seq, me.spanId);
        return { detail: { message: message.slice(0, 500), level } };
      }
      case 'assert': {
        const ok = truthy(this.#expr(a.condition, f, 'Condition'));
        if (!ok) throw new Error(a.message ? this.#text(a.message, f, 'Failure message') : `Assertion failed: ${String(a.condition)}`);
        return { detail: { condition: String(a.condition ?? '') } };
      }
      // ------------------------------------------------ control
      case 'if': {
        const ok = truthy(this.#expr(a.condition, f, 'Condition'));
        await this.#runList(ok ? step.blocks?.then : step.blocks?.else, f, inner);
        return { detail: { branch: ok ? 'then' : 'else' } };
      }
      case 'loop':
        return this.#loop(step, f, inner);
      case 'paginate':
        return this.#paginate(step, f, inner, timeout);
      case 'try':
        return this.#try(step, f, inner);
      case 'group':
        await this.#runList(step.blocks?.body, f, inner);
        return {};
      case 'wait': {
        const ms = Math.max(0, Math.min(3_600_000, num(this.#expr(a.ms, f, 'Milliseconds'), 0)));
        await this.#sleep(ms);
        return { detail: { ms } };
      }
      case 'stop': {
        const status = a.status === 'failed' ? 'failed' : 'succeeded';
        throw new StopSignal(status, a.message ? this.#text(a.message, f, 'Message') : '', me.id);
      }
      // ------------------------------------------------ integration
      case 'http':
        return this.#http(step, f, me, timeout);
      case 'notify': {
        const channels = Array.isArray(a.channels) ? a.channels.map(String) : [];
        if (!channels.length) throw new Error('Choose at least one channel');
        const title = this.#text(a.title, f, 'Title');
        const message = this.#text(a.message ?? '', f, 'Message');
        this.#effect({ kind: 'notify', channels, title, message }, me.seq);
        return { detail: { channels: channels.length, title } };
      }
      case 'metric': {
        const name = String(a.name ?? '').trim();
        if (!/^[A-Za-z][A-Za-z0-9_.\-]{0,199}$/.test(name)) throw new Error('Metric names start with a letter and use letters, digits, _ . and -');
        const raw = this.#expr(a.value, f, 'Value');
        const value = typeof raw === 'number' ? raw : Number(toText(raw).replace(/,/g, ''));
        if (!Number.isFinite(value)) throw new Error(`The value is not a number (${toText(raw).slice(0, 80)})`);
        const tags: Record<string, string> = {};
        for (const [k, v] of Object.entries((a.tags as Record<string, unknown>) ?? {})) tags[k] = this.#text(v, f, `Tag ${k}`);
        this.#effect({ kind: 'metric', name, value, metricKind: a.kind === 'count' ? 'count' : 'gauge', tags }, me.seq);
        return { detail: { name, value, tags } };
      }
      case 'event': {
        const title = this.#text(a.title, f, 'Title');
        const text = this.#text(a.text ?? '', f, 'Text');
        const alertType = (['info', 'success', 'warning', 'error'] as const).find((x) => x === a.alertType) ?? 'info';
        this.#effect({ kind: 'event', title, text, alertType }, me.seq);
        return { detail: { title, alertType } };
      }
      case 'datasetRead': {
        const ds = this.#dataset(a.dataset);
        const where = Object.entries((a.where as Record<string, unknown>) ?? {}).map(([k, v]) => [k, this.#value(v, f, `Where ${k}`)] as const);
        const rows = ds.rows.filter((row) => where.every(([k, v]) => looseEquals(row[k], v) || toText(row[k]) === toText(v)));
        this.#setVar(f, a.var, structuredClone(rows));
        return { detail: { dataset: ds.name, rows: rows.length, truncated: ds.truncated } };
      }
      case 'datasetWrite': {
        const ds = this.#dataset(a.dataset);
        const mode = a.mode === 'upsert' || a.mode === 'update' ? a.mode : 'append';
        const given: Record<string, unknown> = {};
        for (const [k, v] of Object.entries((a.row as Record<string, unknown>) ?? {})) {
          const value = this.#value(v, f, `Column ${k}`);
          given[k] = value === undefined ? null : plain(value);
        }
        // Updates keep the columns they do not set; appends and inserts check every column.
        const row = ds.columns.length ? coerceRow(ds.columns, given, mode !== 'append') : given;
        if (mode !== 'append') {
          if (!ds.uniqueKey) throw new Error(`"${ds.name}" has no unique key; ${mode} needs one`);
          if (row[ds.uniqueKey] === undefined || row[ds.uniqueKey] === null || row[ds.uniqueKey] === '') throw new Error(`The row needs a value for the unique key "${ds.uniqueKey}"`);
        }
        const key = ds.uniqueKey ? toText(row[ds.uniqueKey]) : null;
        const existing = key !== null ? ds.rows.find((r) => toText(r[ds.uniqueKey!]) === key) : undefined;
        if (mode === 'update' && !existing) throw new Error(`No row of "${ds.name}" has ${ds.uniqueKey} = ${key}`);
        if (mode === 'append' && existing) throw new Error(`"${ds.name}" already has a row with ${ds.uniqueKey} = ${key}`);
        const sent = { ...row };
        if (existing) Object.assign(existing, row);
        else {
          const full = { ...row };
          if (mode === 'upsert' && ds.columns.length) for (const col of ds.columns) if (!(col.name in full)) full[col.name] = coerceCell(col, null);
          ds.rows.push(full);
        }
        // The server merges the columns that were set (another run may have changed the others).
        this.#effect({ kind: 'datasetWrite', datasetId: ds.id, mode, row: sent }, me.seq);
        return { detail: { dataset: ds.name, mode, key } };
      }
      case 'approval': {
        if (f.level > 0) throw new Error('Approvals cannot run inside a sub-bot; put the approval in the calling bot');
        const title = this.#text(a.title, f, 'Title') || 'Approval needed';
        const message = this.#text(a.message ?? '', f, 'Details');
        const data = a.data ? plain(this.#expr(a.data, f, 'Data to review')) : null;
        const varName = typeof a.var === 'string' && a.var ? a.var : 'approval';
        const vars = plain(f.vars);
        if (jsonSize(vars) + jsonSize(f.outputs) > RPA_LIMITS.maxPausedVarsBytes) throw new Error(`The run's variables are larger than ${RPA_LIMITS.maxPausedVarsBytes / 1024 / 1024} MB and cannot be kept across an approval; clear large variables (set them to null) before the approval`);
        const screenshot = this.#driver && this.#p.settings.screenshots !== 'off' ? await this.#screenshot(true) : null;
        const pause: RpaPauseInfo = {
          stepId: me.id,
          title,
          message,
          data: this.#masker.maskDeep(data),
          timeoutMinutes: Math.max(1, Math.min(60 * 24 * 30, num(a.timeoutMinutes, 1440))),
          onTimeout: a.onTimeout === 'reject' ? 'reject' : 'fail',
          resumeFrom: typeof a.resumeFrom === 'string' && a.resumeFrom ? a.resumeFrom : null,
          channels: Array.isArray(a.channels) ? a.channels.map(String) : [],
          varName,
          screenshot,
          vars,
          outputs: plain(f.outputs),
        };
        this.#log('info', `Waiting for approval: ${title} (expires in ${minutesText(pause.timeoutMinutes)})`, me.seq, me.spanId);
        throw new PauseSignal(pause);
      }
      case 'subBot':
        return this.#subBot(step, f, inner);
      default:
        throw new Error(`Unknown step type "${step.type}"`);
    }
  }

  #dataset(id: unknown): RpaTaskPayload['datasets'][string] {
    const ds = typeof id === 'string' ? this.#datasets[id] : undefined;
    if (!ds) throw new Error('The dataset does not exist');
    return ds;
  }

  async #loop(step: RpaStep, f: Frame, inner: Pos): Promise<StepResult> {
    const a = step.args;
    const source = String(a.source ?? 'list');
    let items: unknown[];
    if (source === 'dataset') items = structuredClone(this.#dataset(a.dataset).rows);
    else if (source === 'range') {
      const from = Math.trunc(num(this.#expr(a.from ?? '1', f, 'From'), NaN));
      const to = Math.trunc(num(this.#expr(a.to ?? '10', f, 'To'), NaN));
      if (!Number.isFinite(from) || !Number.isFinite(to)) throw new Error('From and To must be numbers');
      const n = Math.min(Math.abs(to - from) + 1, RPA_LIMITS.maxLoopIterations + 1);
      const dir = to >= from ? 1 : -1;
      items = Array.from({ length: n }, (_, i) => from + i * dir);
    } else {
      const v = this.#expr(a.items, f, 'List');
      if (v === null || v === undefined) items = [];
      else if (Array.isArray(v)) items = v;
      else if (typeof v === 'object') items = Object.entries(v as Record<string, unknown>).map(([key, value]) => ({ key, value }));
      else throw new Error(`The list is a ${typeof v}, not a list`);
    }
    const max = Math.max(0, Math.min(RPA_LIMITS.maxLoopIterations, num(a.max, 1000)));
    const as = typeof a.as === 'string' && a.as ? a.as : 'item';
    const count = Math.min(items.length, max);
    for (let i = 0; i < count; i++) {
      this.#checkAbort();
      this.#setVar(f, as, items[i]);
      this.#setVar(f, 'index', i);
      await this.#runList(step.blocks?.body, f, { ...inner, iteration: i });
    }
    if (items.length > max) this.#log('warn', `"${stepTitle(step)}" stopped after ${max} of ${items.length} items (its limit)`);
    return { detail: { iterations: count, items: items.length } };
  }

  async #paginate(step: RpaStep, f: Frame, inner: Pos, timeout: number): Promise<StepResult> {
    const a = step.args;
    const next = this.#target(a.next, f, 'Next button');
    const maxPages = Math.max(1, Math.min(1000, num(a.maxPages, 20)));
    const as = typeof a.as === 'string' && a.as ? a.as : 'page';
    const d = await this.#browser();
    let pages = 0;
    let reason = 'max pages';
    for (let page = 1; page <= maxPages; page++) {
      this.#checkAbort();
      this.#setVar(f, as, page);
      await this.#runList(step.blocks?.body, f, { ...inner, iteration: page - 1 });
      pages = page;
      if (page === maxPages) break;
      const state = await d.call<{ found: boolean; enabled: boolean }>('isEnabled', { target: next }, Math.min(timeout, 2_000));
      if (!state.found || !state.enabled) {
        reason = state.found ? 'next disabled' : 'no next button';
        break;
      }
      const before = (await d.call<{ value: string }>('fingerprint', {}, timeout)).value;
      await d.call('action', { target: next, action: 'click' }, timeout);
      const deadline = this.#now() + timeout;
      for (;;) {
        await this.#sleep(150);
        const now = (await d.call<{ value: string }>('fingerprint', {}, timeout)).value;
        if (now !== before) break;
        if (this.#now() > deadline) throw new Error(`The page did not change within ${timeout} ms after clicking Next`);
      }
      await d.call('loadState', {}, timeout);
    }
    return { detail: { pages, stopped: reason } };
  }

  async #try(step: RpaStep, f: Frame, inner: Pos): Promise<StepResult> {
    const a = step.args;
    const retries = Math.max(0, Math.min(10, Math.trunc(num(a.retries, 0))));
    const backoff = Math.max(0, Math.min(600_000, num(a.backoffMs, 1000)));
    const factor = Math.max(1, Math.min(10, num(a.factor, 2)));
    let last: StepError | null = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        const wait = Math.round(backoff * factor ** (attempt - 1));
        this.#log('warn', `"${stepTitle(step)}": attempt ${attempt} failed (${last?.message}); retrying in ${wait} ms`);
        await this.#sleep(wait);
      }
      try {
        await this.#runList(step.blocks?.body, f, { ...inner, iteration: retries ? attempt : inner.iteration });
        return { detail: { attempts: attempt + 1 } };
      } catch (err) {
        if (!(err instanceof StepError)) throw err;
        last = err;
      }
    }
    if (!step.blocks?.catch?.length) throw last!;
    this.#setVar(f, 'error', { message: last!.message, stepId: last!.stepId, step: last!.label });
    await this.#runList(step.blocks.catch, f, inner);
    return { detail: { attempts: retries + 1, caught: last!.message }, status: 'warning' };
  }

  async #subBot(step: RpaStep, f: Frame, inner: Pos): Promise<StepResult> {
    const a = step.args;
    const botId = String(a.bot ?? '');
    const bot = this.#p.subBots?.[botId];
    if (!bot) throw new Error('The sub-bot does not exist or has no published version');
    if (f.level + 1 > RPA_LIMITS.maxSubBotDepth) throw new Error(`Sub-bots may be nested at most ${RPA_LIMITS.maxSubBotDepth} deep`);
    const given: Record<string, unknown> = {};
    for (const [k, v] of Object.entries((a.inputs as Record<string, unknown>) ?? {})) given[k] = plain(this.#expr(v, f, `Input ${k}`));
    const { values, errors } = resolveInputs(bot.definition.inputs as RpaInputDef[], given);
    if (errors.length) throw new Error(`Sub-bot "${bot.name}": ${errors.join('; ')}`);
    const child = this.#frame(bot, values, `${f.prefix}${step.id}/`, f.level + 1);
    this.#log('info', `Running sub-bot "${bot.name}"${bot.version ? ` v${bot.version}` : ''}`);
    await this.#runList(bot.definition.steps, child, inner);
    const outputs = plain(child.outputs);
    this.#setVar(f, a.var, outputs);
    return { detail: { bot: bot.name, version: bot.version, outputs: preview(outputs, 800) } };
  }

  async #http(step: RpaStep, f: Frame, me: { spanId: string }, timeout: number): Promise<StepResult> {
    const a = step.args;
    const method = String(a.method ?? 'GET').toUpperCase();
    const url = this.#text(a.url, f, 'URL').trim();
    if (!/^https?:\/\//i.test(url)) throw new Error(`"${url}" is not an http(s) URL`);
    const headers: Record<string, string> = { 'user-agent': 'Vigil-RPA/1.0', traceparent: `00-${this.#p.traceId}-${me.spanId}-01` };
    for (const [k, v] of Object.entries((a.headers as Record<string, unknown>) ?? {})) headers[k.toLowerCase()] = this.#text(v, f, `Header ${k}`);
    let body: string | undefined;
    if (method !== 'GET' && a.body !== undefined && a.body !== '') {
      const v = this.#value(a.body, f, 'Body');
      body = typeof v === 'string' ? v : JSON.stringify(v);
      if (!headers['content-type']) headers['content-type'] = /^\s*[[{]/.test(body) ? 'application/json' : 'text/plain';
    }
    const started = this.#now();
    const ac = AbortSignal.any([this.#signal, AbortSignal.timeout(timeout)]);
    let res: Response;
    try {
      res = await this.#fetch(url, { method, headers, body, signal: ac, redirect: 'follow' });
    } catch (err) {
      this.#checkAbort();
      const e = err as Error & { cause?: { code?: string; message?: string } };
      if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error(`${method} ${url} did not answer within ${timeout} ms`);
      throw new Error(`${method} ${url} failed: ${e.cause?.code ?? e.cause?.message ?? e.message}`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > LIMITS.maxHttpBody) {
          await reader.cancel().catch(() => {});
          throw new Error(`The response of ${method} ${url} is larger than ${LIMITS.maxHttpBody / 1024 / 1024} MB`);
        }
        chunks.push(Buffer.from(value));
      }
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let parsed: unknown = text;
    const ctype = res.headers.get('content-type') ?? '';
    if (/json/i.test(ctype) || /^\s*[[{]/.test(text)) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    const response = { status: res.status, ok: res.ok, headers: Object.fromEntries(res.headers.entries()), body: parsed };
    const durationMs = this.#now() - started;
    const failOnError = a.failOnError !== false;
    if (failOnError && res.status >= 400) {
      const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 200);
      throw new Error(`${method} ${url} answered ${res.status} ${res.statusText}${snippet ? `: ${snippet}` : ''}`);
    }
    this.#setVar(f, a.var, response);
    const extracted: Record<string, unknown> = {};
    for (const [name, pathSrc] of Object.entries((a.extract as Record<string, unknown>) ?? {})) {
      const path = this.#text(pathSrc, f, `Extract ${name}`);
      const value = runJsonPath(parsed, path)[0] ?? null;
      this.#setVar(f, name, value);
      extracted[name] = preview(value, 200);
    }
    return { detail: { method, url, status: res.status, durationMs, bytes: size, extracted }, status: res.status >= 400 ? 'warning' : 'succeeded' };
  }

  // ---------------------------------------------------------------- resume after an approval

  async #resume(root: Frame): Promise<void> {
    const r = this.#p.resume!;
    for (const [k, v] of Object.entries(r.vars ?? {})) this.#setVar(root, k, v);
    root.outputs = { ...(r.outputs ?? {}) };
    const decision: RpaDecision = r.decision;
    this.#setVar(root, r.varName || 'approval', { approved: decision.approved, comment: decision.comment, by: decision.by, at: decision.at });
    this.#log('info', 'Resumed after the approval');
    const steps = this.#p.bot.definition.steps;
    if (r.resumeFrom) {
      const again = findStep(steps, r.resumeFrom);
      if (!again) throw new StepError(`The step to re-run (${r.resumeFrom}) no longer exists`, r.stepId, 'Resume');
      await this.#runStep(again.step, root, { depth: 0, iteration: null, parentSpanId: this.#p.rootSpanId });
    }
    const path = this.#pathTo(steps, r.stepId);
    if (!path) throw new StepError(`The approval step (${r.stepId}) no longer exists in this version`, r.stepId, 'Resume');
    await this.#continueAfter(path, 0, root);
  }

  /** Lists and indexes from the top level down to the step. */
  #pathTo(steps: RpaStep[], id: string): Array<{ list: RpaStep[]; index: number; block: RpaBlockName | null }> | null {
    const walk = (list: RpaStep[], block: RpaBlockName | null): Array<{ list: RpaStep[]; index: number; block: RpaBlockName | null }> | null => {
      for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (s.id === id) return [{ list, index: i, block }];
        for (const [name, children] of Object.entries(s.blocks ?? {}) as Array<[RpaBlockName, RpaStep[] | undefined]>) {
          if (!children?.length) continue;
          const sub = walk(children, name);
          if (sub) return [{ list, index: i, block }, ...sub];
        }
      }
      return null;
    };
    return walk(steps, null);
  }

  async #continueAfter(path: Array<{ list: RpaStep[]; index: number; block: RpaBlockName | null }>, level: number, f: Frame): Promise<void> {
    const here = path[level];
    const pos: Pos = { depth: level, iteration: null, parentSpanId: this.#p.rootSpanId };
    if (level < path.length - 1) {
      const container = here.list[here.index];
      const innerBlock = path[level + 1].block;
      if (container.type === 'try' && innerBlock === 'body') {
        try {
          await this.#continueAfter(path, level + 1, f);
        } catch (err) {
          if (!(err instanceof StepError) || !container.blocks?.catch?.length) throw err;
          this.#setVar(f, 'error', { message: err.message, stepId: err.stepId, step: err.label });
          await this.#runList(container.blocks.catch, f, { ...pos, depth: level + 1 });
        }
      } else await this.#continueAfter(path, level + 1, f);
    }
    await this.#runList(here.list.slice(here.index + 1), f, pos);
  }
}

export { MASK };
