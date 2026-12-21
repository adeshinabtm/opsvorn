// Load test metrics: the per-location aggregator the engine records into, its mergeable snapshot
// (what locations report and the server keeps), threshold evaluation and the run summary.
import {
  compare,
  parseThreshold,
  THRESHOLD_METRICS,
  TIMING_PARTS,
  type ErrorSample,
  type RunSummary,
  type StepSummary,
  type ThresholdResult,
  type ThresholdSpec,
  type TimingPart,
  type TrendStats,
} from '../shared/loadtest';
import { EMPTY_TREND, Histogram, type HistJson } from './histogram';

export const MAX_ERROR_SAMPLES = 5;
export const MAX_ERROR_KEYS = 200;
export const ERROR_SNIPPET = 512;

export { ERROR_CLASSES, ERROR_CLASS_LABELS, type ErrorClass } from '../shared/loadtest';

/** One HTTP request (every redirect hop is one). Timings in ms. */
export interface RequestRecord {
  /** 0 when there was no response. */
  status: number;
  failed: boolean;
  duration: number;
  blocked: number;
  connecting: number;
  tls: number;
  sending: number;
  waiting: number;
  receiving: number;
  bytesIn: number;
  bytesOut: number;
}

export interface StatusAgg {
  count: number;
  failed: number;
  d: Histogram;
}

/** Everything recorded for one flow step. */
export class StepAgg {
  reqs = 0;
  failed = 0;
  bytesIn = 0;
  bytesOut = 0;
  readonly t = Object.fromEntries(TIMING_PARTS.map((p) => [p, new Histogram()])) as Record<TimingPart, Histogram>;
  readonly statuses = new Map<number, StatusAgg>();
  readonly checks = new Map<string, { passes: number; fails: number }>();
  // The current second.
  tickReqs = 0;
  tickFailed = 0;
  readonly tick = new Histogram();
  /** Whether a tick has carried this step's name yet. */
  named = false;

  constructor(
    readonly key: string,
    readonly scenario: string,
    readonly group: string,
    readonly id: string,
    readonly name: string,
    readonly method: string,
  ) {}
}

export interface IterAgg {
  count: number;
  dropped: number;
  interrupted: number;
  d: Histogram;
}

export interface ErrorAgg {
  class: string;
  step: string;
  count: number;
  samples: ErrorSample[];
}

export interface WsAgg {
  sessions: number;
  failed: number;
  sent: number;
  received: number;
  connecting: Histogram;
  session: Histogram;
}

export interface BrowserAgg {
  pages: number;
  failed: number;
  lcp: Histogram;
  fcp: Histogram;
  ttfb: Histogram;
  cls: Histogram;
  load: Histogram;
}

// ---------------------------------------------------------------- wire forms

export interface StepJson {
  key: string;
  scenario: string;
  group: string;
  id: string;
  name: string;
  method: string;
  reqs: number;
  failed: number;
  bin: number;
  bout: number;
  t: Partial<Record<TimingPart, HistJson>>;
  st: Array<{ status: number; count: number; failed: number; d: HistJson }>;
  checks: Array<{ name: string; passes: number; fails: number }>;
}

export interface SnapshotJson {
  v: 1;
  startedAt: number;
  endedAt: number;
  /** Seconds of load. */
  elapsed: number;
  vusMax: number;
  steps: StepJson[];
  iterations: Array<{ scenario: string; count: number; dropped: number; interrupted: number; d: HistJson }>;
  groups: Array<{ scenario: string; group: string; d: HistJson }>;
  errors: ErrorAgg[];
  ws?: { sessions: number; failed: number; sent: number; received: number; connecting: HistJson; session: HistJson };
  browser?: { pages: number; failed: number; lcp: HistJson; fcp: HistJson; ttfb: HistJson; cls: HistJson; load: HistJson };
}

/** One second at one location, as the engine reports it. */
export interface TickPoint {
  /** Epoch ms of the start of the second. */
  at: number;
  /** Seconds since the location started its load. */
  el: number;
  vus: number;
  reqs: number;
  failed: number;
  iters: number;
  dropped: number;
  bin: number;
  bout: number;
  cp: number;
  cf: number;
  avg: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
  /** The second's latency histogram (multi-location runs, to merge percentiles exactly). */
  h?: HistJson;
  /** Per step: [requests, failed, sum ms, max ms, p95 ms]. */
  st?: Record<string, [number, number, number, number, number | null]>;
  /** Per step latency histograms (with `h`), for percentile metrics. */
  sh?: Record<string, HistJson>;
  /** Names of the steps in `st` that no earlier tick carried (k6 scripts name requests as they run). */
  sn?: Record<string, string>;
}

// ---------------------------------------------------------------- the aggregator

export class RunStats {
  readonly steps = new Map<string, StepAgg>();
  readonly iterations = new Map<string, IterAgg>();
  readonly groups = new Map<string, { scenario: string; group: string; d: Histogram }>();
  readonly errors = new Map<string, ErrorAgg>();
  vusMax = 0;
  startedAt = 0;
  endedAt = 0;
  elapsed = 0;
  ws: WsAgg | null = null;
  browser: BrowserAgg | null = null;
  // The current second.
  private tickHist = new Histogram();
  private tickReqs = 0;
  private tickFailed = 0;
  private tickIters = 0;
  private tickDropped = 0;
  private tickIn = 0;
  private tickOut = 0;
  private tickChecksPass = 0;
  private tickChecksFail = 0;
  /** The last ten seconds of [requests, failed] for the error-rate guard. */
  readonly window: Array<[number, number]> = [];

  static stepKey(scenario: string, id: string): string {
    return `${scenario}/${id}`;
  }

  step(scenario: string, group: string, id: string, name: string, method: string): StepAgg {
    const key = RunStats.stepKey(scenario, id);
    let s = this.steps.get(key);
    if (!s) {
      s = new StepAgg(key, scenario, group, id, name, method);
      this.steps.set(key, s);
    }
    return s;
  }

  request(step: StepAgg, r: RequestRecord): void {
    step.reqs++;
    step.bytesIn += r.bytesIn;
    step.bytesOut += r.bytesOut;
    step.t.duration.record(r.duration);
    step.t.blocked.record(r.blocked);
    step.t.connecting.record(r.connecting);
    step.t.tls.record(r.tls);
    step.t.sending.record(r.sending);
    step.t.waiting.record(r.waiting);
    step.t.receiving.record(r.receiving);
    let st = step.statuses.get(r.status);
    if (!st) {
      st = { count: 0, failed: 0, d: new Histogram() };
      step.statuses.set(r.status, st);
    }
    st.count++;
    st.d.record(r.duration);
    step.tickReqs++;
    step.tick.record(r.duration);
    this.tickReqs++;
    this.tickHist.record(r.duration);
    this.tickIn += r.bytesIn;
    this.tickOut += r.bytesOut;
    if (r.failed) {
      step.failed++;
      st.failed++;
      step.tickFailed++;
      this.tickFailed++;
    }
  }

  /** Bytes that were not part of a timed request (WebSocket frames). */
  bytes(bytesIn: number, bytesOut: number): void {
    this.tickIn += bytesIn;
    this.tickOut += bytesOut;
  }

  check(step: StepAgg, name: string, passed: boolean): void {
    let c = step.checks.get(name);
    if (!c) {
      c = { passes: 0, fails: 0 };
      step.checks.set(name, c);
    }
    if (passed) {
      c.passes++;
      this.tickChecksPass++;
    } else {
      c.fails++;
      this.tickChecksFail++;
    }
  }

  private iter(scenario: string): IterAgg {
    let it = this.iterations.get(scenario);
    if (!it) {
      it = { count: 0, dropped: 0, interrupted: 0, d: new Histogram() };
      this.iterations.set(scenario, it);
    }
    return it;
  }

  /** A finished iteration; interrupted ones (stopped mid-flow) don't count as iterations. */
  iteration(scenario: string, durationMs: number, interrupted = false): void {
    const it = this.iter(scenario);
    if (interrupted) {
      it.interrupted++;
      return;
    }
    it.count++;
    it.d.record(durationMs);
    this.tickIters++;
  }

  dropped(scenario: string, n = 1): void {
    this.iter(scenario).dropped += n;
    this.tickDropped += n;
  }

  group(scenario: string, group: string, durationMs: number): void {
    const key = `${scenario}/${group}`;
    let g = this.groups.get(key);
    if (!g) {
      g = { scenario, group, d: new Histogram() };
      this.groups.set(key, g);
    }
    g.d.record(durationMs);
  }

  error(cls: string, step: string, sample: Omit<ErrorSample, 'step'>): void {
    const key = `${cls}/${step}`;
    let e = this.errors.get(key);
    if (!e) {
      if (this.errors.size >= MAX_ERROR_KEYS) return;
      e = { class: cls, step, count: 0, samples: [] };
      this.errors.set(key, e);
    }
    e.count++;
    if (e.samples.length < MAX_ERROR_SAMPLES) e.samples.push({ ...sample, step, response: sample.response?.slice(0, ERROR_SNIPPET) });
  }

  wsAgg(): WsAgg {
    return (this.ws ??= { sessions: 0, failed: 0, sent: 0, received: 0, connecting: new Histogram(), session: new Histogram() });
  }

  browserAgg(): BrowserAgg {
    return (this.browser ??= { pages: 0, failed: 0, lcp: new Histogram(), fcp: new Histogram(), ttfb: new Histogram(), cls: new Histogram(10_000), load: new Histogram() });
  }

  observeVus(n: number): void {
    if (n > this.vusMax) this.vusMax = n;
  }

  /** Closes the current second and starts the next. */
  takeTick(at: number, el: number, vus: number, withHist: boolean): TickPoint {
    const h = this.tickHist;
    const [p50, p90, p95, p99] = h.percentiles([50, 90, 95, 99]);
    const st: TickPoint['st'] = {};
    const sh: NonNullable<TickPoint['sh']> = {};
    const sn: NonNullable<TickPoint['sn']> = {};
    for (const s of this.steps.values()) {
      if (!s.tickReqs) continue;
      st[s.key] = [s.tickReqs, s.tickFailed, round3(s.tick.sum), round3(s.tick.max), nullableRound(s.tick.percentile(95))];
      if (withHist && s.tick.n) sh[s.key] = s.tick.toJSON();
      if (!s.named) {
        sn[s.key] = s.name;
        s.named = true;
      }
      s.tickReqs = 0;
      s.tickFailed = 0;
      s.tick.reset();
    }
    const point: TickPoint = {
      at,
      el: Math.round(el * 10) / 10,
      vus,
      reqs: this.tickReqs,
      failed: this.tickFailed,
      iters: this.tickIters,
      dropped: this.tickDropped,
      bin: this.tickIn,
      bout: this.tickOut,
      cp: this.tickChecksPass,
      cf: this.tickChecksFail,
      avg: nullableRound(h.mean()),
      p50: nullableRound(p50 ?? null),
      p90: nullableRound(p90 ?? null),
      p95: nullableRound(p95 ?? null),
      p99: nullableRound(p99 ?? null),
      max: h.n ? round3(h.max) : null,
    };
    if (Object.keys(st).length) point.st = st;
    if (withHist && h.n) point.h = h.toJSON();
    if (withHist && Object.keys(sh).length) point.sh = sh;
    if (Object.keys(sn).length) point.sn = sn;
    this.window.push([this.tickReqs, this.tickFailed]);
    if (this.window.length > 10) this.window.shift();
    h.reset();
    this.tickReqs = 0;
    this.tickFailed = 0;
    this.tickIters = 0;
    this.tickDropped = 0;
    this.tickIn = 0;
    this.tickOut = 0;
    this.tickChecksPass = 0;
    this.tickChecksFail = 0;
    return point;
  }

  /** Requests and failures over the last ten seconds. */
  recentErrors(): { reqs: number; failed: number } {
    let reqs = 0;
    let failed = 0;
    for (const [r, f] of this.window) {
      reqs += r;
      failed += f;
    }
    return { reqs, failed };
  }

  toJSON(): SnapshotJson {
    const snap: SnapshotJson = {
      v: 1,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      elapsed: Math.round(this.elapsed * 1000) / 1000,
      vusMax: this.vusMax,
      steps: [...this.steps.values()].map((s) => ({
        key: s.key,
        scenario: s.scenario,
        group: s.group,
        id: s.id,
        name: s.name,
        method: s.method,
        reqs: s.reqs,
        failed: s.failed,
        bin: s.bytesIn,
        bout: s.bytesOut,
        t: Object.fromEntries(TIMING_PARTS.filter((p) => s.t[p].n).map((p) => [p, s.t[p].toJSON()])),
        st: [...s.statuses].map(([status, a]) => ({ status, count: a.count, failed: a.failed, d: a.d.toJSON() })),
        checks: [...s.checks].map(([name, c]) => ({ name, passes: c.passes, fails: c.fails })),
      })),
      iterations: [...this.iterations].map(([scenario, it]) => ({ scenario, count: it.count, dropped: it.dropped, interrupted: it.interrupted, d: it.d.toJSON() })),
      groups: [...this.groups.values()].map((g) => ({ scenario: g.scenario, group: g.group, d: g.d.toJSON() })),
      errors: [...this.errors.values()].map((e) => ({ ...e, samples: e.samples.map((x) => ({ ...x })) })),
    };
    if (this.ws) {
      const w = this.ws;
      snap.ws = { sessions: w.sessions, failed: w.failed, sent: w.sent, received: w.received, connecting: w.connecting.toJSON(), session: w.session.toJSON() };
    }
    if (this.browser) {
      const b = this.browser;
      snap.browser = { pages: b.pages, failed: b.failed, lcp: b.lcp.toJSON(), fcp: b.fcp.toJSON(), ttfb: b.ttfb.toJSON(), cls: b.cls.toJSON(), load: b.load.toJSON() };
    }
    return snap;
  }

  /** Adds another location's (or an earlier) snapshot to this one. */
  merge(snap: SnapshotJson, location?: string): this {
    if (snap.startedAt && (!this.startedAt || snap.startedAt < this.startedAt)) this.startedAt = snap.startedAt;
    if (snap.endedAt > this.endedAt) this.endedAt = snap.endedAt;
    this.elapsed = Math.max(this.elapsed, snap.elapsed);
    this.vusMax += snap.vusMax;
    for (const sj of snap.steps) {
      const s = this.step(sj.scenario, sj.group, sj.id, sj.name, sj.method);
      s.reqs += sj.reqs;
      s.failed += sj.failed;
      s.bytesIn += sj.bin;
      s.bytesOut += sj.bout;
      for (const p of TIMING_PARTS) if (sj.t[p]) s.t[p].merge(sj.t[p]);
      for (const st of sj.st) {
        const a = s.statuses.get(st.status) ?? { count: 0, failed: 0, d: new Histogram() };
        a.count += st.count;
        a.failed += st.failed;
        a.d.merge(st.d);
        s.statuses.set(st.status, a);
      }
      for (const c of sj.checks) {
        const a = s.checks.get(c.name) ?? { passes: 0, fails: 0 };
        a.passes += c.passes;
        a.fails += c.fails;
        s.checks.set(c.name, a);
      }
    }
    for (const ij of snap.iterations) {
      const it = this.iter(ij.scenario);
      it.count += ij.count;
      it.dropped += ij.dropped;
      it.interrupted += ij.interrupted;
      it.d.merge(ij.d);
    }
    for (const gj of snap.groups) {
      const key = `${gj.scenario}/${gj.group}`;
      const g = this.groups.get(key) ?? { scenario: gj.scenario, group: gj.group, d: new Histogram() };
      g.d.merge(gj.d);
      this.groups.set(key, g);
    }
    for (const ej of snap.errors) {
      const key = `${ej.class}/${ej.step}`;
      const e = this.errors.get(key) ?? { class: ej.class, step: ej.step, count: 0, samples: [] };
      e.count += ej.count;
      for (const sample of ej.samples) if (e.samples.length < MAX_ERROR_SAMPLES) e.samples.push(location && !sample.location ? { ...sample, location } : sample);
      this.errors.set(key, e);
    }
    if (snap.ws) {
      const w = this.wsAgg();
      w.sessions += snap.ws.sessions;
      w.failed += snap.ws.failed;
      w.sent += snap.ws.sent;
      w.received += snap.ws.received;
      w.connecting.merge(snap.ws.connecting);
      w.session.merge(snap.ws.session);
    }
    if (snap.browser) {
      const b = this.browserAgg();
      b.pages += snap.browser.pages;
      b.failed += snap.browser.failed;
      b.lcp.merge(snap.browser.lcp);
      b.fcp.merge(snap.browser.fcp);
      b.ttfb.merge(snap.browser.ttfb);
      b.cls.merge(snap.browser.cls);
      b.load.merge(snap.browser.load);
    }
    return this;
  }

  static fromSnapshots(snaps: Array<{ snapshot: SnapshotJson; location?: string }>): RunStats {
    const stats = new RunStats();
    for (const s of snaps) stats.merge(s.snapshot, s.location);
    return stats;
  }

  totals(): { reqs: number; failed: number; bytesIn: number; bytesOut: number; checksPass: number; checksFail: number; iterations: number; dropped: number; interrupted: number } {
    let reqs = 0;
    let failed = 0;
    let bytesIn = 0;
    let bytesOut = 0;
    let checksPass = 0;
    let checksFail = 0;
    for (const s of this.steps.values()) {
      reqs += s.reqs;
      failed += s.failed;
      bytesIn += s.bytesIn;
      bytesOut += s.bytesOut;
      for (const c of s.checks.values()) {
        checksPass += c.passes;
        checksFail += c.fails;
      }
    }
    let iterations = 0;
    let dropped = 0;
    let interrupted = 0;
    for (const it of this.iterations.values()) {
      iterations += it.count;
      dropped += it.dropped;
      interrupted += it.interrupted;
    }
    return { reqs, failed, bytesIn, bytesOut, checksPass, checksFail, iterations, dropped, interrupted };
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Three decimals for ms and counts, six significant digits below 1 so a 0.067% failure rate isn't stored as 0.1%. */
function roundObserved(n: number): number {
  return Math.abs(n) < 1 ? Number(n.toPrecision(6)) : round3(n);
}

function nullableRound(n: number | null | undefined): number | null {
  return n === null || n === undefined || !Number.isFinite(n) ? null : round3(n);
}

// ---------------------------------------------------------------- thresholds

const normGroup = (g: string) => g.replace(/^::/, '').toLowerCase();

function stepMatches(s: StepAgg, tags: Record<string, string>): boolean {
  if (tags.step !== undefined && s.name !== tags.step && s.id !== tags.step) return false;
  if (tags.group !== undefined && normGroup(s.group) !== normGroup(tags.group)) return false;
  if (tags.scenario !== undefined && s.scenario !== tags.scenario) return false;
  if (tags.method !== undefined && s.method.toUpperCase() !== tags.method.toUpperCase()) return false;
  return true;
}

const TIMING_BY_METRIC: Record<string, TimingPart> = {
  http_req_duration: 'duration',
  http_req_blocked: 'blocked',
  http_req_connecting: 'connecting',
  http_req_tls_handshaking: 'tls',
  http_req_sending: 'sending',
  http_req_waiting: 'waiting',
  http_req_receiving: 'receiving',
};

type Observation = { kind: 'trend'; h: Histogram } | { kind: 'rate'; passes: number; total: number } | { kind: 'counter'; count: number } | { kind: 'gauge'; value: number };

/** The samples a metric selector matches. */
export function observe(stats: RunStats, metric: string, tags: Record<string, string>): Observation {
  const timing = TIMING_BY_METRIC[metric];
  const statusFilter = tags.status !== undefined ? Number(tags.status) : null;
  if (tags.status !== undefined && !Number.isFinite(statusFilter)) throw new Error(`status:"${tags.status}" is not a status code`);
  const steps = [...stats.steps.values()].filter((s) => stepMatches(s, tags));
  if (timing) {
    const h = new Histogram();
    if (statusFilter !== null && timing !== 'duration') throw new Error('Filter by status only on http_req_duration, http_reqs and http_req_failed');
    for (const s of steps) {
      if (statusFilter !== null) h.merge(s.statuses.get(statusFilter)?.d);
      else h.merge(s.t[timing]);
    }
    return { kind: 'trend', h };
  }
  switch (metric) {
    case 'http_reqs':
    case 'http_req_failed': {
      let total = 0;
      let failed = 0;
      for (const s of steps) {
        if (statusFilter !== null) {
          const a = s.statuses.get(statusFilter);
          total += a?.count ?? 0;
          failed += a?.failed ?? 0;
        } else {
          total += s.reqs;
          failed += s.failed;
        }
      }
      return metric === 'http_reqs' ? { kind: 'counter', count: total } : { kind: 'rate', passes: failed, total };
    }
    case 'checks': {
      let passes = 0;
      let total = 0;
      for (const s of steps) {
        for (const [name, c] of s.checks) {
          if (tags.check !== undefined && name !== tags.check) continue;
          passes += c.passes;
          total += c.passes + c.fails;
        }
      }
      return { kind: 'rate', passes, total };
    }
    case 'data_received':
    case 'data_sent': {
      let count = 0;
      for (const s of steps) count += metric === 'data_received' ? s.bytesIn : s.bytesOut;
      return { kind: 'counter', count };
    }
    case 'iterations':
    case 'dropped_iterations': {
      let count = 0;
      for (const [scenario, it] of stats.iterations) {
        if (tags.scenario !== undefined && scenario !== tags.scenario) continue;
        count += metric === 'iterations' ? it.count : it.dropped;
      }
      return { kind: 'counter', count };
    }
    case 'iteration_duration': {
      const h = new Histogram();
      for (const [scenario, it] of stats.iterations) if (tags.scenario === undefined || scenario === tags.scenario) h.merge(it.d);
      return { kind: 'trend', h };
    }
    case 'group_duration': {
      const h = new Histogram();
      for (const g of stats.groups.values()) {
        if (tags.scenario !== undefined && g.scenario !== tags.scenario) continue;
        if (tags.group !== undefined && normGroup(g.group) !== normGroup(tags.group)) continue;
        h.merge(g.d);
      }
      return { kind: 'trend', h };
    }
    case 'vus_max':
      return { kind: 'gauge', value: stats.vusMax };
    case 'ws_connecting':
      return { kind: 'trend', h: stats.ws?.connecting ?? new Histogram() };
    case 'ws_session_duration':
      return { kind: 'trend', h: stats.ws?.session ?? new Histogram() };
    case 'ws_sessions_failed':
      return { kind: 'rate', passes: stats.ws?.failed ?? 0, total: stats.ws?.sessions ?? 0 };
    case 'browser_web_vital_lcp':
      return { kind: 'trend', h: stats.browser?.lcp ?? new Histogram() };
    case 'browser_web_vital_fcp':
      return { kind: 'trend', h: stats.browser?.fcp ?? new Histogram() };
    case 'browser_web_vital_ttfb':
      return { kind: 'trend', h: stats.browser?.ttfb ?? new Histogram() };
    case 'browser_web_vital_cls':
      return { kind: 'trend', h: stats.browser?.cls ?? new Histogram(10_000) };
  }
  throw new Error(`Unknown metric "${metric}"`);
}

/** The value a threshold compares: null when nothing matched. */
export function thresholdValue(stats: RunStats, spec: Pick<ThresholdSpec, 'metric' | 'condition'>, elapsedSec: number): number | null {
  const t = parseThreshold(spec);
  const tags = { ...t.tags };
  delete tags.location;
  const o = observe(stats, t.metric, tags);
  switch (o.kind) {
    case 'trend': {
      if (!o.h.n) return null;
      if (t.agg === 'count') return o.h.n;
      if (t.agg === 'avg') return o.h.mean();
      if (t.agg === 'min') return o.h.min;
      if (t.agg === 'max') return o.h.max;
      if (t.agg === 'med') return o.h.percentile(50);
      return o.h.percentile(t.p ?? 95);
    }
    case 'rate':
      if (t.agg === 'count') return o.passes;
      return o.total ? o.passes / o.total : null;
    case 'counter':
      if (t.agg === 'rate') return elapsedSec > 0 ? o.count / elapsedSec : null;
      return o.count;
    case 'gauge':
      return o.value;
  }
}

export interface EvaluateOptions {
  /** Seconds of load, for counter rates and delayAbortEval. */
  elapsedSec: number;
  /** Per-location stats for {location:"…"} filters. */
  byLocation?: Map<string, RunStats>;
  /** Only thresholds that may abort now (abortOnFail and past their delay). */
  abortOnly?: boolean;
}

export function evaluateThresholds(stats: RunStats, specs: ThresholdSpec[], opts: EvaluateOptions): ThresholdResult[] {
  const out: ThresholdResult[] = [];
  for (const spec of specs) {
    if (opts.abortOnly && (!spec.abortOnFail || opts.elapsedSec < (spec.delayAbortEval ?? 0))) continue;
    const base: ThresholdResult = { metric: spec.metric, condition: spec.condition, ok: true, observed: null, abortOnFail: Boolean(spec.abortOnFail) };
    try {
      const t = parseThreshold(spec);
      let source = stats;
      if (t.tags.location !== undefined) {
        const loc = opts.byLocation?.get(t.tags.location);
        if (!loc) {
          out.push({ ...base, error: `No data from location "${t.tags.location}"` });
          continue;
        }
        source = loc;
      }
      const observed = thresholdValue(source, spec, opts.elapsedSec);
      if (observed === null) {
        out.push({ ...base, error: 'No matching samples' });
        continue;
      }
      out.push({ ...base, observed: roundObserved(observed), ok: compare(observed, t.op, t.value) });
    } catch (err) {
      out.push({ ...base, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}

/** Validates threshold specs; returns one message per invalid spec. */
export function thresholdErrors(specs: ThresholdSpec[]): string[] {
  const errors: string[] = [];
  for (const spec of specs) {
    try {
      parseThreshold(spec);
    } catch (err) {
      errors.push(`${spec.metric} ${spec.condition}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------- the summary

function trend(h: Histogram | undefined): TrendStats {
  if (!h?.n) return { ...EMPTY_TREND };
  const s = h.stats();
  return {
    count: s.count,
    avg: nullableRound(s.avg),
    min: nullableRound(s.min),
    med: nullableRound(s.med),
    max: nullableRound(s.max),
    p90: nullableRound(s.p90),
    p95: nullableRound(s.p95),
    p99: nullableRound(s.p99),
  };
}

export function buildSummary(stats: RunStats, opts: { durationSec: number; thresholds: ThresholdResult[]; locations: RunSummary['locations'] }): RunSummary {
  const totals = stats.totals();
  const dur = Math.max(opts.durationSec, 0.001);
  const timingHists = Object.fromEntries(TIMING_PARTS.map((p) => [p, new Histogram()])) as Record<TimingPart, Histogram>;
  const statusCounts = new Map<number, number>();
  const steps: StepSummary[] = [];
  const checkList: RunSummary['checkList'] = [];
  for (const s of stats.steps.values()) {
    for (const p of TIMING_PARTS) timingHists[p].merge(s.t[p]);
    for (const [status, a] of s.statuses) statusCounts.set(status, (statusCounts.get(status) ?? 0) + a.count);
    let passes = 0;
    let fails = 0;
    for (const [name, c] of s.checks) {
      passes += c.passes;
      fails += c.fails;
      checkList.push({ name, step: s.name, group: s.group, scenario: s.scenario, passes: c.passes, fails: c.fails });
    }
    steps.push({
      key: s.key,
      name: s.name,
      group: s.group,
      scenario: s.scenario,
      method: s.method,
      reqs: s.reqs,
      failed: s.failed,
      failRate: s.reqs ? s.failed / s.reqs : 0,
      rps: Math.round((s.reqs / dur) * 100) / 100,
      duration: trend(s.t.duration),
      waiting: trend(s.t.waiting),
      checks: { passes, fails },
      statuses: [...s.statuses].map(([status, a]) => ({ status, count: a.count })).sort((a, b) => a.status - b.status),
    });
  }
  const iterHist = new Histogram();
  for (const it of stats.iterations.values()) iterHist.merge(it.d);
  const checksTotal = totals.checksPass + totals.checksFail;
  const summary: RunSummary = {
    durationSec: Math.round(opts.durationSec * 10) / 10,
    reqs: totals.reqs,
    rps: Math.round((totals.reqs / dur) * 100) / 100,
    failed: totals.failed,
    failRate: totals.reqs ? totals.failed / totals.reqs : 0,
    iterations: totals.iterations,
    iterationRate: Math.round((totals.iterations / dur) * 100) / 100,
    dropped: totals.dropped,
    interrupted: totals.interrupted,
    vusMax: stats.vusMax,
    dataReceived: totals.bytesIn,
    dataSent: totals.bytesOut,
    checks: { passes: totals.checksPass, fails: totals.checksFail, rate: checksTotal ? totals.checksPass / checksTotal : null },
    timings: Object.fromEntries(TIMING_PARTS.map((p) => [p, trend(timingHists[p])])) as Record<TimingPart, TrendStats>,
    iterationDuration: trend(iterHist),
    steps,
    groups: [...stats.groups.values()].map((g) => ({ name: g.group.replace(/^::/, ''), scenario: g.scenario, count: g.d.n, duration: trend(g.d) })),
    scenarios: [...stats.iterations].map(([name, it]) => ({ name, iterations: it.count, dropped: it.dropped, interrupted: it.interrupted, duration: trend(it.d) })),
    statuses: [...statusCounts].map(([status, count]) => ({ status, count })).sort((a, b) => a.status - b.status),
    errors: [...stats.errors.values()].sort((a, b) => b.count - a.count).map((e) => ({ class: e.class, step: e.step, count: e.count, samples: e.samples })),
    checkList,
    locations: opts.locations,
    thresholds: opts.thresholds,
  };
  if (stats.ws) {
    const w = stats.ws;
    summary.ws = { sessions: w.sessions, failed: w.failed, messagesSent: w.sent, messagesReceived: w.received, connecting: trend(w.connecting), session: trend(w.session) };
  }
  if (stats.browser) {
    const b = stats.browser;
    summary.browser = { pages: b.pages, failed: b.failed, lcp: trend(b.lcp), fcp: trend(b.fcp), ttfb: trend(b.ttfb), cls: trend(b.cls), load: trend(b.load) };
  }
  return summary;
}

/** Threshold metric names that exist (for editors). */
export const KNOWN_METRICS = Object.keys(THRESHOLD_METRICS);
