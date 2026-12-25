// Load testing types and pure helpers shared by the server (src/loadtest, api/loadtests.ts) and the
// web UI (@shared/loadtest). Nothing here may import Node modules.
//
// Conventions: executor durations are seconds, request timings milliseconds, times epoch ms.
import type { Assertion } from './types';

// ---------------------------------------------------------------- durations

const DURATION_PART = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
const UNIT_SECONDS: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400 };

/** Seconds from "1m30s", "500ms", "2h", "45" (seconds) or a number. NaN when it cannot be parsed. */
export function parseDuration(v: string | number | null | undefined): number {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : Number.NaN;
  const s = String(v ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
  if (!s) return Number.NaN;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  let total = 0;
  let consumed = 0;
  for (const m of s.matchAll(DURATION_PART)) {
    total += Number(m[1]) * UNIT_SECONDS[m[2]!]!;
    consumed += m[0].length;
  }
  return consumed === s.length && consumed > 0 ? total : Number.NaN;
}

/** "1h5m", "1m30s", "45s", "500ms" (k6 style). */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  if (seconds > 0 && seconds < 1) return `${Math.round(seconds * 1000)}ms`;
  let s = Math.round(seconds);
  if (s === 0) return '0s';
  const parts: string[] = [];
  const d = Math.floor(s / 86_400);
  if (d) parts.push(`${d}d`);
  s -= d * 86_400;
  const h = Math.floor(s / 3600);
  if (h) parts.push(`${h}h`);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  if (m) parts.push(`${m}m`);
  s -= m * 60;
  if (s) parts.push(`${s}s`);
  return parts.join('');
}

/** "0.4 ms", "616 ms", "1.25 s" for logs and messages. */
export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '–';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`;
}

// ---------------------------------------------------------------- executors

export const EXECUTOR_TYPES = ['constant-vus', 'ramping-vus', 'constant-arrival-rate', 'ramping-arrival-rate', 'per-vu-iterations', 'shared-iterations'] as const;
export type ExecutorType = (typeof EXECUTOR_TYPES)[number];

export const EXECUTOR_META: Record<ExecutorType, { label: string; model: 'closed' | 'open' | 'iterations'; description: string }> = {
  'constant-vus': { label: 'Constant VUs', model: 'closed', description: 'A fixed number of virtual users loop over the flow for a duration.' },
  'ramping-vus': { label: 'Ramping VUs', model: 'closed', description: 'Virtual users ramp up and down through stages.' },
  'constant-arrival-rate': {
    label: 'Constant arrival rate',
    model: 'open',
    description: 'Starts iterations at a fixed rate, whatever the response times (open model).',
  },
  'ramping-arrival-rate': { label: 'Ramping arrival rate', model: 'open', description: 'Iteration starts per second ramp through stages (open model).' },
  'per-vu-iterations': { label: 'Per-VU iterations', model: 'iterations', description: 'Each virtual user runs the flow a fixed number of times.' },
  'shared-iterations': { label: 'Shared iterations', model: 'iterations', description: 'Virtual users share a fixed total number of iterations.' },
};

export interface Stage {
  /** Seconds. */
  duration: number;
  /** VUs (ramping-vus) or iterations per timeUnit (ramping-arrival-rate) at the end of the stage. */
  target: number;
}

export interface ExecutorConfig {
  type: ExecutorType;
  /** constant-vus, per-vu-iterations, shared-iterations. */
  vus?: number;
  /** ramping-vus. */
  startVUs?: number;
  /** ramping-vus and ramping-arrival-rate. */
  stages?: Stage[];
  /** Seconds: constant-vus and constant-arrival-rate. */
  duration?: number;
  /** constant-arrival-rate: iterations per timeUnit. */
  rate?: number;
  /** ramping-arrival-rate: iterations per timeUnit at the start. */
  startRate?: number;
  /** Seconds (default 1). */
  timeUnit?: number;
  /** Arrival-rate executors: VUs created up front, and the most they may grow to. */
  preAllocatedVUs?: number;
  maxVUs?: number;
  /** per-vu-iterations: per VU; shared-iterations: in total. */
  iterations?: number;
  /** Seconds (per-vu-iterations, shared-iterations; default 10 minutes). */
  maxDuration?: number;
  /** Seconds in-flight iterations get to finish when the executor ends (default 30). */
  gracefulStop?: number;
  /** ramping-vus: seconds an iteration gets to finish when its VU is ramped down (default 30). */
  gracefulRampDown?: number;
  /** Seconds after the run starts before this scenario starts. */
  startTime?: number;
}

export const DEFAULT_GRACEFUL_STOP = 30;
export const DEFAULT_MAX_DURATION = 600;

/** Seconds the executor schedules work for (without startTime and graceful stop). */
export function executorDuration(ex: ExecutorConfig): number {
  switch (ex.type) {
    case 'constant-vus':
    case 'constant-arrival-rate':
      return Math.max(0, ex.duration ?? 0);
    case 'ramping-vus':
    case 'ramping-arrival-rate':
      return (ex.stages ?? []).reduce((sum, s) => sum + Math.max(0, s.duration), 0);
    case 'per-vu-iterations':
    case 'shared-iterations':
      return Math.max(0, ex.maxDuration ?? DEFAULT_MAX_DURATION);
  }
}

export function gracefulStopOf(ex: ExecutorConfig): number {
  return Math.max(0, ex.gracefulStop ?? DEFAULT_GRACEFUL_STOP);
}

/** Linear interpolation through stages starting at `start`; the last target holds afterwards. */
function stagedValue(start: number, stages: Stage[], t: number): number {
  let from = start;
  let at = 0;
  for (const s of stages) {
    if (t < at + s.duration) return s.duration > 0 ? from + ((s.target - from) * (t - at)) / s.duration : s.target;
    at += s.duration;
    from = s.target;
  }
  return from;
}

/** VUs a closed-model executor wants active `t` seconds after it starts. */
export function targetVusAt(ex: ExecutorConfig, t: number): number {
  if (t < 0) return 0;
  switch (ex.type) {
    case 'constant-vus':
      return t < (ex.duration ?? 0) ? Math.max(0, Math.floor(ex.vus ?? 1)) : 0;
    case 'ramping-vus': {
      if (t >= executorDuration(ex)) return 0;
      return Math.max(0, Math.floor(stagedValue(ex.startVUs ?? 0, ex.stages ?? [], t) + 1e-9));
    }
    case 'per-vu-iterations':
    case 'shared-iterations':
      return t < executorDuration(ex) ? Math.max(0, Math.floor(ex.vus ?? 1)) : 0;
    default:
      return 0;
  }
}

/** Iterations per second an open-model executor starts at `t` seconds. */
export function arrivalRateAt(ex: ExecutorConfig, t: number): number {
  const unit = Math.max(0.001, ex.timeUnit ?? 1);
  if (t < 0 || t >= executorDuration(ex)) return 0;
  if (ex.type === 'constant-arrival-rate') return Math.max(0, ex.rate ?? 0) / unit;
  if (ex.type === 'ramping-arrival-rate') return Math.max(0, stagedValue(ex.startRate ?? 0, ex.stages ?? [], t)) / unit;
  return 0;
}

/** Iterations an open-model executor has scheduled in [0, t] (the integral of the rate). */
function cumulativeArrivals(ex: ExecutorConfig, t: number): number {
  const unit = Math.max(0.001, ex.timeUnit ?? 1);
  const end = Math.min(t, executorDuration(ex));
  if (end <= 0) return 0;
  if (ex.type === 'constant-arrival-rate') return (Math.max(0, ex.rate ?? 0) / unit) * end;
  let total = 0;
  let from = Math.max(0, ex.startRate ?? 0) / unit;
  let at = 0;
  for (const s of ex.stages ?? []) {
    const to = Math.max(0, s.target) / unit;
    const span = Math.min(s.duration, end - at);
    if (span <= 0) break;
    const slope = s.duration > 0 ? (to - from) / s.duration : 0;
    total += from * span + (slope * span * span) / 2;
    at += s.duration;
    from = to;
  }
  return total;
}

/**
 * How many iterations an arrival-rate executor should have started by `t` seconds. Iteration i
 * (0-based) starts when the integral of the rate reaches i, so a constant 10/s starts iterations at
 * 0, 0.1, 0.2 … s and exactly rate × duration of them; a ramp from 0 starts its first one once the
 * integral reaches 1. The scheduler starts the missing ones on every tick, so it never drifts.
 */
export function arrivalsBy(ex: ExecutorConfig, t: number): number {
  if (t < 0) return 0;
  const startsAtZero = ex.type === 'constant-arrival-rate' ? (ex.rate ?? 0) > 0 : (ex.startRate ?? 0) > 0;
  const total = totalArrivals(ex);
  const n = cumulativeArrivals(ex, t);
  return Math.min(total, startsAtZero ? Math.floor(n + 1e-9) + 1 : Math.floor(n + 1e-9));
}

/** The number of iterations an arrival-rate executor starts over its whole duration. */
export function totalArrivals(ex: ExecutorConfig): number {
  const n = cumulativeArrivals(ex, executorDuration(ex));
  const startsAtZero = ex.type === 'constant-arrival-rate' ? (ex.rate ?? 0) > 0 : (ex.startRate ?? 0) > 0;
  return startsAtZero ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9);
}

/** The most VUs the executor can use. */
export function maxVusOf(ex: ExecutorConfig): number {
  switch (ex.type) {
    case 'constant-vus':
    case 'per-vu-iterations':
    case 'shared-iterations':
      return Math.max(0, Math.floor(ex.vus ?? 1));
    case 'ramping-vus':
      return Math.max(Math.floor(ex.startVUs ?? 0), ...(ex.stages ?? []).map((s) => Math.floor(s.target)), 0);
    case 'constant-arrival-rate':
    case 'ramping-arrival-rate':
      return Math.max(Math.floor(ex.maxVUs ?? 0), Math.floor(ex.preAllocatedVUs ?? 1), 0);
  }
}

/** Peak iterations per second of an open-model executor (null for closed models). */
export function peakArrivalRate(ex: ExecutorConfig): number | null {
  const unit = Math.max(0.001, ex.timeUnit ?? 1);
  if (ex.type === 'constant-arrival-rate') return Math.max(0, ex.rate ?? 0) / unit;
  if (ex.type === 'ramping-arrival-rate') return Math.max(ex.startRate ?? 0, ...(ex.stages ?? []).map((s) => s.target), 0) / unit;
  return null;
}

/** k-th share (0-based) of an integer split over `count` parts: 10 over 3 → 4, 3, 3. */
export function splitInt(n: number, index: number, count: number): number {
  const total = Math.max(0, Math.floor(n));
  if (count <= 1) return total;
  return Math.floor(total / count) + (index < total % count ? 1 : 0);
}

/** The part of an executor that one of `count` locations runs (VUs, rates and iterations split). */
export function splitExecutor(ex: ExecutorConfig, index: number, count: number): ExecutorConfig {
  if (count <= 1) return { ...ex, stages: ex.stages?.map((s) => ({ ...s })) };
  const out: ExecutorConfig = { ...ex };
  const atLeastOne = (n: number | undefined, def: number) => Math.max(1, Math.ceil((n ?? def) / count));
  switch (ex.type) {
    case 'constant-vus':
    case 'per-vu-iterations':
      out.vus = splitInt(ex.vus ?? 1, index, count);
      break;
    case 'shared-iterations':
      out.vus = Math.max(1, splitInt(ex.vus ?? 1, index, count));
      out.iterations = splitInt(ex.iterations ?? 1, index, count);
      break;
    case 'ramping-vus':
      out.startVUs = splitInt(ex.startVUs ?? 0, index, count);
      out.stages = (ex.stages ?? []).map((s) => ({ duration: s.duration, target: splitInt(s.target, index, count) }));
      break;
    case 'constant-arrival-rate':
      out.rate = (ex.rate ?? 0) / count;
      out.preAllocatedVUs = atLeastOne(ex.preAllocatedVUs, 1);
      out.maxVUs = atLeastOne(ex.maxVUs ?? ex.preAllocatedVUs, 1);
      break;
    case 'ramping-arrival-rate':
      out.startRate = (ex.startRate ?? 0) / count;
      out.stages = (ex.stages ?? []).map((s) => ({ duration: s.duration, target: s.target / count }));
      out.preAllocatedVUs = atLeastOne(ex.preAllocatedVUs, 1);
      out.maxVUs = atLeastOne(ex.maxVUs ?? ex.preAllocatedVUs, 1);
      break;
  }
  return out;
}

/** Which stage of a staged executor `t` falls in, as "2/3"; null for executors without stages. */
export function stageAt(ex: ExecutorConfig, t: number): { index: number; count: number } | null {
  const stages = ex.stages ?? [];
  if (!stages.length || (ex.type !== 'ramping-vus' && ex.type !== 'ramping-arrival-rate')) return null;
  let at = 0;
  for (let i = 0; i < stages.length; i++) {
    at += stages[i]!.duration;
    if (t < at) return { index: i, count: stages.length };
  }
  return { index: stages.length - 1, count: stages.length };
}

// ---------------------------------------------------------------- flows

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface KeyValue {
  name: string;
  value: string;
}

/** Seconds; random between min and max when max is above min. */
export interface Think {
  min: number;
  max?: number;
}

export type BodyType = 'none' | 'json' | 'form' | 'raw';

export const EXTRACTION_SOURCES = ['json', 'regex', 'header', 'cookie', 'status'] as const;
export type LoadExtractionSource = (typeof EXTRACTION_SOURCES)[number];

export interface LoadExtraction {
  /** Variable name, used as {{name}} in later steps of the same iteration. */
  name: string;
  source: LoadExtractionSource;
  /** JSONPath (json), regex with an optional capture group (regex), header or cookie name. */
  path?: string;
}

export interface HttpStep {
  kind: 'http';
  id: string;
  name: string;
  method: HttpMethod;
  /** Templated; a path ("/api/cart") is resolved against the test's base URL. */
  url: string;
  query?: KeyValue[];
  headers?: KeyValue[];
  bodyType?: BodyType;
  /** json and raw bodies (templated). */
  body?: string;
  /** form bodies (application/x-www-form-urlencoded, templated). */
  form?: KeyValue[];
  checks?: Assertion[];
  extract?: LoadExtraction[];
  /** Pause after the step. */
  think?: Think | null;
  timeoutMs?: number;
  followRedirects?: boolean;
  /** Statuses that are not failures for http_req_failed (default "200-399"). */
  expectedStatus?: string;
}

export interface GroupStep {
  kind: 'group';
  id: string;
  name: string;
  steps: FlowStep[];
}

export interface SleepStep {
  kind: 'sleep';
  id: string;
  name: string;
  think: Think;
}

/** Opens a WebSocket, sends messages and waits for replies (counts ws_* metrics). */
export interface WsStep {
  kind: 'ws';
  id: string;
  name: string;
  /** ws:// or wss:// (or a path resolved against the base URL). */
  url: string;
  headers?: KeyValue[];
  /** Sent in order once connected (templated). */
  messages?: string[];
  /** A substring every expected reply contains ("" accepts any message). */
  expect?: string;
  /** Replies to wait for before closing (default: one per sent message). */
  expectCount?: number;
  /** Keep the connection open this long after the replies (ms). */
  holdMs?: number;
  timeoutMs?: number;
  think?: Think | null;
}

/** Loads a page in Chromium (hybrid browser VU) and records Web Vitals. */
export interface BrowserStep {
  kind: 'browser';
  id: string;
  name: string;
  url: string;
  /** CSS selector to wait for before measuring. */
  waitFor?: string;
  timeoutMs?: number;
  think?: Think | null;
}

export type FlowStep = HttpStep | GroupStep | SleepStep | WsStep | BrowserStep;

export const DATA_MODES = ['shared', 'per-vu'] as const;
export const DATA_ORDERS = ['sequential', 'random', 'unique'] as const;

export interface DataBinding {
  /** The name of one of the test's data files. */
  file: string;
  /** shared: one cursor for all VUs; per-vu: each VU walks its own rows. */
  mode: (typeof DATA_MODES)[number];
  /** unique: a row is used once (shared) or each VU keeps its own row (per-vu). */
  order: (typeof DATA_ORDERS)[number];
}

export interface Scenario {
  /** Unique within the test; a tag on every metric. */
  name: string;
  executor: ExecutorConfig;
  flow: FlowStep[];
  data?: DataBinding | null;
  /** Browser VUs run the flow's browser steps in Chromium (1–5 VUs). */
  browser?: boolean;
  /** k6 script tests: the exported function this scenario's VUs run (default "default"). */
  exec?: string;
}

export interface DataFile {
  name: string;
  /** CSV with a header row. */
  content: string;
}

export interface ThresholdSpec {
  /** "http_req_duration" or "http_req_duration{step:\"Pay\"}". */
  metric: string;
  /** "p(95)<500", "rate<0.01", "avg<200". */
  condition: string;
  /** Stop the run as soon as the threshold fails. */
  abortOnFail?: boolean;
  /** Seconds after the start before abortOnFail is evaluated. */
  delayAbortEval?: number;
}

export interface LoadTestOptions {
  /** New TCP/TLS connections for every iteration instead of keep-alive reuse per VU. */
  freshConnections?: boolean;
  /** Accept invalid TLS certificates. */
  insecureTls?: boolean;
  /** Default per-request timeout (ms, default 30000). */
  httpTimeoutMs?: number;
  /** Abort the run when the error rate over the last 10 seconds passes this percentage. */
  maxErrorRate?: number | null;
  /** Redirects followed per request (default 10). */
  maxRedirects?: number;
  userAgent?: string;
}

export interface LoadTestSchedule {
  enabled: boolean;
  /** Five-field cron. */
  cron: string;
  timezone: string;
}

export interface LoadTestNotify {
  channelIds: string[];
  /** When to post run results to the channels. */
  on: 'always' | 'failure' | 'change' | 'never';
  /** Page the service's on-call when a scheduled run fails its thresholds (auto-resolves on the next pass). */
  page: boolean;
}

export const NOTIFY_ON = ['always', 'failure', 'change', 'never'] as const;

export interface LoadTestConfig {
  baseUrl: string;
  variables: Record<string, string>;
  scenarios: Scenario[];
  thresholds: ThresholdSpec[];
  dataFiles: DataFile[];
  options: LoadTestOptions;
  /** k6 script (kind "script"). */
  script?: string;
}

export type LoadTestKind = 'flow' | 'script';

/** A problem found while reading a k6 script (line is 1-based). */
export interface K6Issue {
  line: number | null;
  message: string;
}

/** What Opsvorn reads from a k6 script without running it. */
export interface K6Analysis {
  errors: K6Issue[];
  warnings: K6Issue[];
  /** From `export const options` (scenarios, or the vus/duration/iterations/stages shortcuts). */
  scenarios: Scenario[];
  thresholds: ThresholdSpec[];
  options: LoadTestOptions;
  /** Exported names ("default", "setup", "options", …). */
  exports: string[];
  hasSetup: boolean;
  hasTeardown: boolean;
  /** Imported modules, e.g. "k6/http". */
  modules: string[];
  /** Absolute URLs found in the script's requests (checked against the allowlist before a run). */
  urls: string[];
  /** Files the script open()s by name: the test's data files with these names. */
  files: string[];
  /** http.* call sites. */
  requests: number;
}

/** Script VUs per location: each one is a JavaScript isolate (about 10 MB). */
export const MAX_SCRIPT_VUS = 200;

/** A test as the API returns it. Secret values are never returned: only their names. */
export interface LoadTest {
  id: string;
  name: string;
  description: string;
  tags: string[];
  kind: LoadTestKind;
  serviceId: string | null;
  /** APM service name for trace correlation and the live overlay. */
  apmService: string | null;
  config: LoadTestConfig;
  /** Secret names with a masked value. */
  secrets: Record<string, string>;
  locations: string[];
  schedule: LoadTestSchedule | null;
  notify: LoadTestNotify;
  baselineRunId: string | null;
  nextRunAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LoadTestListItem extends Pick<LoadTest, 'id' | 'name' | 'description' | 'tags' | 'kind' | 'serviceId' | 'apmService' | 'locations' | 'schedule' | 'nextRunAt' | 'updatedAt'> {
  scenarios: number;
  maxVus: number;
  durationSec: number;
  lastRun: RunListItem | null;
  /** The last runs, oldest first, for sparklines. */
  recent: Array<{ id: string; number: number; status: RunStatus; result: RunResult; p95: number | null; rps: number | null; startedAt: string | null }>;
  running: number;
}

// ---------------------------------------------------------------- runs

export const RUN_STATUSES = ['queued', 'running', 'completed', 'stopped', 'aborted', 'error'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export type RunResult = 'passed' | 'failed' | null;
export type RunTrigger = 'manual' | 'schedule' | 'api';
export type RunMode = 'test' | 'breakpoint';

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running'];

export interface TrendStats {
  count: number;
  avg: number | null;
  min: number | null;
  med: number | null;
  max: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
}

export const TIMING_PARTS = ['duration', 'blocked', 'connecting', 'tls', 'sending', 'waiting', 'receiving'] as const;
export type TimingPart = (typeof TIMING_PARTS)[number];

export const TIMING_LABELS: Record<TimingPart, { metric: string; label: string }> = {
  duration: { metric: 'http_req_duration', label: 'Duration' },
  blocked: { metric: 'http_req_blocked', label: 'Blocked' },
  connecting: { metric: 'http_req_connecting', label: 'Connecting' },
  tls: { metric: 'http_req_tls_handshaking', label: 'TLS handshake' },
  sending: { metric: 'http_req_sending', label: 'Sending' },
  waiting: { metric: 'http_req_waiting', label: 'Waiting (TTFB)' },
  receiving: { metric: 'http_req_receiving', label: 'Receiving' },
};

export const ERROR_CLASSES = ['timeout', 'connection_refused', 'connection_reset', 'dns', 'tls', 'http_4xx', 'http_5xx', 'blocked', 'check', 'ws', 'browser', 'script', 'other'] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];

/** How run reports name each error class. */
export const ERROR_CLASS_LABELS: Record<string, string> = {
  timeout: 'Timeout',
  connection_refused: 'Connection refused',
  connection_reset: 'Connection reset',
  dns: 'DNS failure',
  tls: 'TLS error',
  http_4xx: 'HTTP 4xx',
  http_5xx: 'HTTP 5xx',
  blocked: 'Blocked by the allowlist',
  check: 'Failed check',
  ws: 'WebSocket error',
  browser: 'Browser error',
  script: 'Script error',
  other: 'Other error',
};

export interface ErrorSample {
  at: number;
  step: string;
  method: string;
  url: string;
  status: number | null;
  message: string;
  /** The first bytes of the response body. */
  response?: string;
  location?: string;
}

export interface StepSummary {
  key: string;
  name: string;
  group: string;
  scenario: string;
  method: string;
  reqs: number;
  failed: number;
  failRate: number;
  rps: number;
  duration: TrendStats;
  waiting: TrendStats;
  checks: { passes: number; fails: number };
  statuses: Array<{ status: number; count: number }>;
}

export interface ThresholdResult {
  metric: string;
  condition: string;
  ok: boolean;
  /** The observed value (ms for durations, 0–1 for rates). */
  observed: number | null;
  abortOnFail: boolean;
  /** This threshold stopped the run. */
  aborted?: boolean;
  error?: string;
}

export interface LocationSummary {
  id: string;
  name: string;
  status: string;
  reqs: number;
  rps: number;
  failRate: number;
  p95: number | null;
  vusMax: number;
  error?: string | null;
}

export interface RunSummary {
  /** Seconds the run generated load. */
  durationSec: number;
  reqs: number;
  rps: number;
  failed: number;
  failRate: number;
  iterations: number;
  iterationRate: number;
  dropped: number;
  interrupted: number;
  vusMax: number;
  dataReceived: number;
  dataSent: number;
  checks: { passes: number; fails: number; rate: number | null };
  timings: Record<TimingPart, TrendStats>;
  iterationDuration: TrendStats;
  steps: StepSummary[];
  groups: Array<{ name: string; scenario: string; count: number; duration: TrendStats }>;
  scenarios: Array<{ name: string; iterations: number; dropped: number; interrupted: number; duration: TrendStats }>;
  statuses: Array<{ status: number; count: number }>;
  errors: Array<{ class: string; step: string; count: number; samples: ErrorSample[] }>;
  checkList: Array<{ name: string; step: string; group: string; scenario: string; passes: number; fails: number }>;
  ws?: { sessions: number; failed: number; messagesSent: number; messagesReceived: number; connecting: TrendStats; session: TrendStats };
  browser?: { pages: number; failed: number; lcp: TrendStats; fcp: TrendStats; ttfb: TrendStats; cls: TrendStats; load: TrendStats };
  locations: LocationSummary[];
  thresholds: ThresholdResult[];
}

/** One second of a run (merged across locations unless `location` is set). */
export interface RunPoint {
  /** Epoch ms of the second (or of the first second of a downsampled window). */
  t: number;
  /** Seconds since the load started. */
  el: number;
  vus: number;
  reqs: number;
  failed: number;
  iterations: number;
  dropped: number;
  bytesIn: number;
  bytesOut: number;
  checksPass: number;
  checksFail: number;
  avg: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export interface RunLiveLocation {
  /** queued, running, or the task's final status (succeeded, failed, cancelled, timed_out, lost). */
  status: string;
  elapsed: number;
  vus: number;
  /** Requests and failures so far. */
  reqs?: number;
  failed?: number;
  /** The last second's requests and p95. */
  rps?: number;
  p95?: number | null;
  error?: string | null;
}

export interface RunStopping {
  by: 'user' | 'threshold' | 'error_rate' | 'allowlist' | 'limit' | 'script' | 'server' | 'breakpoint';
  reason: string;
  at: number;
  name?: string | null;
  /** The threshold that stopped the run. */
  threshold?: { metric: string; condition: string } | null;
}

export interface RunLive {
  elapsed: number;
  /** Planned seconds of load (without graceful stops). */
  planned: number;
  stage: string | null;
  vus: number;
  rps: number;
  p95: number | null;
  failRate: number;
  thresholds: ThresholdResult[];
  locations: Record<string, RunLiveLocation>;
  /** Set once a stop was requested (by a user, a threshold, the error-rate guard or the server). */
  stopping?: RunStopping | null;
  updatedAt: number;
}

export interface RunListItem {
  id: string;
  testId: string;
  testName?: string;
  number: number;
  status: RunStatus;
  result: RunResult;
  trigger: RunTrigger;
  mode: RunMode;
  startedByName: string | null;
  version: string | null;
  commit: string | null;
  locations: string[];
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationSec: number | null;
  reqs: number | null;
  rps: number | null;
  p95: number | null;
  failRate: number | null;
  vusMax: number | null;
  abortReason: string | null;
  note: string | null;
  /** Active runs: how far along they are. */
  progress?: { elapsed: number; planned: number; vus: number; rps: number; p95: number | null; stopping: boolean } | null;
}

/** A pointer to another run of the same test. */
export interface RunRef {
  id: string;
  number: number;
  status: RunStatus;
  result: RunResult;
}

export interface BreakingPoint {
  /** Requests per second achieved at the highest step where every threshold held. */
  maxSustainableRps: number | null;
  /** Target arrival rate (iterations/s) of the first step at which a threshold broke. */
  brokeAtRps: number | null;
  brokenBy: string | null;
  /** targetRps is the step's arrival rate in iterations/s; rps is the requests/s it achieved. */
  steps: Array<{ targetRps: number; rps: number; p95: number | null; p99: number | null; failRate: number; ok: boolean; failing: string[] }>;
}

export interface RunDetail extends RunListItem {
  testName: string;
  serviceId: string | null;
  apmService: string | null;
  config: LoadTestConfig;
  overrides: Record<string, unknown>;
  summary: RunSummary | null;
  live: RunLive | null;
  error: string | null;
  plannedSec: number;
  traceIdPrefix: string;
  tracesUrl: string;
  breakpoint: BreakingPoint | null;
  logs: Array<{ at: number; level: string; message: string; location?: string }>;
  isBaseline: boolean;
  ok: boolean | null;
  /** The test's baseline run (unless this is it). */
  baseline?: RunRef | null;
  /** The previous finished run of the test. */
  previous?: RunRef | null;
  /** Absolute link to this run in Opsvorn. */
  url?: string;
}

/** One finished run on a test's trend chart. */
export interface TrendPoint {
  id: string;
  number: number;
  status: RunStatus;
  result: RunResult;
  mode: RunMode;
  trigger: RunTrigger;
  startedAt: string | null;
  durationSec: number | null;
  reqs: number | null;
  rps: number | null;
  p95: number | null;
  p99: number | null;
  failRate: number | null;
  vusMax: number | null;
  version: string | null;
  commit: string | null;
}

/** The target service's server-side numbers (APM entry spans) during a run. */
export interface ApmOverlay {
  service: string | null;
  /** Bucket size in ms. */
  step: number;
  from: number;
  to: number;
  /** Server-side requests per second, error rate in percent (0–100) and p95 in ms. */
  points: Array<{ t: number; rps: number | null; errorRate: number | null; p95: number | null }>;
  warnings: string[];
}

// ---------------------------------------------------------------- safety

export interface LoadTestSettings {
  /** VUs across all scenarios and locations of a run. */
  maxVus: number;
  /** Requests per second across a run (enforced by the engine). */
  maxRps: number;
  /** Seconds of load. */
  maxDurationSec: number;
  maxConcurrentRuns: number;
  /** Default auto-abort error rate (percent) for tests that don't set one; null disables. */
  defaultMaxErrorRate: number | null;
  /** Run k6 scripts inside the server (node:vm is not a security boundary). Private runners always may. */
  allowScriptsOnServer: boolean;
}

export const DEFAULT_SETTINGS: LoadTestSettings = {
  maxVus: 500,
  maxRps: 2000,
  maxDurationSec: 3600,
  maxConcurrentRuns: 2,
  defaultMaxErrorRate: 50,
  allowScriptsOnServer: false,
};

export type TargetMethod = 'manual' | 'dns' | 'file';

export interface AllowlistEntry {
  id: string;
  /** A hostname ("shop.example.com", matches its subdomains too) or host:port. */
  host: string;
  method: TargetMethod;
  token: string;
  verified: boolean;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  note: string;
  createdByName: string | null;
  createdAt: string;
}

/** True when `host` (and port) is covered by an allowlist pattern ("example.com", "example.com:8080"). */
export function hostAllowed(host: string, port: string | number | null | undefined, patterns: string[]): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const p = port === null || port === undefined || port === '' ? '' : String(port);
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(pattern);
    if (!m) continue;
    const ph = m[1]!.replace(/^\[|\]$/g, '').replace(/^\*\./, '');
    if (m[2] && m[2] !== p) continue;
    if (h === ph || h.endsWith(`.${ph}`)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- thresholds

export type MetricKind = 'trend' | 'rate' | 'counter' | 'gauge';

export const THRESHOLD_METRICS: Record<string, { kind: MetricKind; unit: 'ms' | 'bytes' | '' | 'score'; label: string }> = {
  http_req_duration: { kind: 'trend', unit: 'ms', label: 'Request duration' },
  http_req_waiting: { kind: 'trend', unit: 'ms', label: 'Time to first byte' },
  http_req_blocked: { kind: 'trend', unit: 'ms', label: 'Blocked' },
  http_req_connecting: { kind: 'trend', unit: 'ms', label: 'Connecting' },
  http_req_tls_handshaking: { kind: 'trend', unit: 'ms', label: 'TLS handshake' },
  http_req_sending: { kind: 'trend', unit: 'ms', label: 'Sending' },
  http_req_receiving: { kind: 'trend', unit: 'ms', label: 'Receiving' },
  http_req_failed: { kind: 'rate', unit: '', label: 'Failed requests' },
  http_reqs: { kind: 'counter', unit: '', label: 'Requests' },
  checks: { kind: 'rate', unit: '', label: 'Checks passing' },
  iterations: { kind: 'counter', unit: '', label: 'Iterations' },
  iteration_duration: { kind: 'trend', unit: 'ms', label: 'Iteration duration' },
  dropped_iterations: { kind: 'counter', unit: '', label: 'Dropped iterations' },
  group_duration: { kind: 'trend', unit: 'ms', label: 'Group duration' },
  data_received: { kind: 'counter', unit: 'bytes', label: 'Data received' },
  data_sent: { kind: 'counter', unit: 'bytes', label: 'Data sent' },
  vus_max: { kind: 'gauge', unit: '', label: 'Peak VUs' },
  ws_connecting: { kind: 'trend', unit: 'ms', label: 'WebSocket connect' },
  ws_session_duration: { kind: 'trend', unit: 'ms', label: 'WebSocket session' },
  ws_sessions_failed: { kind: 'rate', unit: '', label: 'Failed WebSocket sessions' },
  browser_web_vital_lcp: { kind: 'trend', unit: 'ms', label: 'Largest contentful paint' },
  browser_web_vital_fcp: { kind: 'trend', unit: 'ms', label: 'First contentful paint' },
  browser_web_vital_ttfb: { kind: 'trend', unit: 'ms', label: 'Browser TTFB' },
  browser_web_vital_cls: { kind: 'trend', unit: 'score', label: 'Cumulative layout shift' },
};

export const THRESHOLD_AGGS: Record<MetricKind, string[]> = {
  trend: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)', 'count'],
  rate: ['rate', 'count'],
  counter: ['count', 'rate'],
  gauge: ['value', 'max', 'min'],
};

/** Tag filters a threshold may use. */
export const THRESHOLD_TAGS = ['step', 'group', 'scenario', 'status', 'method', 'check', 'location'] as const;

export type ThresholdAgg = 'avg' | 'min' | 'max' | 'med' | 'p' | 'count' | 'rate' | 'value';
export type ThresholdOp = '<' | '<=' | '>' | '>=' | '==' | '!=';

export interface ParsedThreshold {
  metric: string;
  tags: Record<string, string>;
  agg: ThresholdAgg;
  /** Percentile for agg "p". */
  p?: number;
  op: ThresholdOp;
  value: number;
}

/** Parses `http_req_duration{step:"Pay",status:200}` into a name and tag filters. */
export function parseMetricSelector(text: string): { metric: string; tags: Record<string, string> } {
  const m = /^\s*([a-z_][a-z0-9_]*)\s*(?:\{(.*)\})?\s*$/i.exec(text);
  if (!m) throw new Error(`"${text}" is not a metric name like http_req_duration or http_req_duration{step:"Pay"}`);
  const metric = m[1]!;
  if (!THRESHOLD_METRICS[metric]) throw new Error(`Unknown metric "${metric}"`);
  const tags: Record<string, string> = {};
  const body = (m[2] ?? '').trim();
  if (body) {
    const re = /\s*([a-z_][a-z0-9_]*)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^,]*?))\s*(?:,|$)/giy;
    let consumed = 0;
    for (let part = re.exec(body); part && part[0]; part = re.exec(body)) {
      const key = part[1]!.toLowerCase();
      if (!(THRESHOLD_TAGS as readonly string[]).includes(key)) throw new Error(`Unknown tag "${key}" (use ${THRESHOLD_TAGS.join(', ')})`);
      tags[key] = (part[2] ?? part[3] ?? part[4] ?? '').replace(/\\(.)/g, '$1');
      consumed = re.lastIndex;
    }
    if (consumed < body.length) throw new Error(`Could not read the tag filter "{${body}}"`);
  }
  return { metric, tags };
}

/** Parses `p(95)<500`, `rate<0.01`, `avg < 200ms`, `rate<1%` (durations in ms; % divides by 100). */
export function parseCondition(text: string): Omit<ParsedThreshold, 'metric' | 'tags'> {
  const m = /^\s*(avg|min|max|med|count|rate|value|p\(\s*(\d+(?:\.\d+)?)\s*\))\s*(<=|>=|===|==|!=|<|>)\s*(-?\d+(?:\.\d+)?)\s*(ms|s|%)?\s*$/i.exec(text);
  if (!m) throw new Error(`"${text}" is not a condition like p(95)<500 or rate<0.01`);
  const aggText = m[1]!.toLowerCase();
  const agg = (aggText.startsWith('p(') ? 'p' : aggText) as ThresholdAgg;
  const p = m[2] ? Number(m[2]) : undefined;
  if (p !== undefined && (p <= 0 || p > 100)) throw new Error('Percentiles must be between 0 and 100');
  let value = Number(m[4]);
  if (m[5] === 's') value *= 1000;
  if (m[5] === '%') value /= 100;
  const op = (m[3] === '===' ? '==' : m[3]) as ThresholdOp;
  return { agg, ...(p !== undefined ? { p } : {}), op, value };
}

export function parseThreshold(spec: Pick<ThresholdSpec, 'metric' | 'condition'>): ParsedThreshold {
  const sel = parseMetricSelector(spec.metric);
  const cond = parseCondition(spec.condition);
  const kind = THRESHOLD_METRICS[sel.metric]!.kind;
  const allowed: Record<MetricKind, ThresholdAgg[]> = {
    trend: ['avg', 'min', 'max', 'med', 'p', 'count'],
    rate: ['rate', 'count'],
    counter: ['count', 'rate'],
    gauge: ['value', 'max', 'min'],
  };
  if (!allowed[kind].includes(cond.agg)) {
    throw new Error(`${sel.metric} is a ${kind} metric: use ${THRESHOLD_AGGS[kind].join(', ')}`);
  }
  return { ...sel, ...cond };
}

export function compare(observed: number, op: ThresholdOp, value: number): boolean {
  switch (op) {
    case '<':
      return observed < value;
    case '<=':
      return observed <= value;
    case '>':
      return observed > value;
    case '>=':
      return observed >= value;
    case '==':
      return observed === value;
    case '!=':
      return observed !== value;
  }
}

/** How to show a threshold's observed value ("412 ms", "0.8%", "1,204"). */
export function formatThresholdValue(metric: string, condition: string, value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  let agg = 'avg';
  try {
    agg = parseCondition(condition).agg;
  } catch {
    /* fall back on the metric kind */
  }
  const name = metric.replace(/\{.*$/, '').trim();
  const meta = THRESHOLD_METRICS[name];
  if (agg === 'count') return Math.round(value).toLocaleString('en-US');
  if (meta?.kind === 'rate') return `${(value * 100).toFixed(value < 0.001 && value > 0 ? 3 : 2)}%`;
  if (agg === 'rate') return `${value.toFixed(value < 10 ? 2 : 1)}/s`;
  if (meta?.unit === 'ms') return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${value.toFixed(value < 10 ? 2 : 0)} ms`;
  if (meta?.unit === 'bytes') return `${Math.round(value).toLocaleString('en-US')} B`;
  return value.toLocaleString('en-US', { maximumFractionDigits: 3 });
}

// ---------------------------------------------------------------- load profile (charts and limits)

export interface ProfileSeries {
  scenario: string;
  unit: 'vus' | 'rps';
  points: Array<[number, number]>;
}

/** Seconds from the run start until every scenario has finished (including graceful stops). */
export function testDuration(scenarios: Scenario[], withGrace = false): number {
  let end = 0;
  for (const s of scenarios) {
    const start = Math.max(0, s.executor.startTime ?? 0);
    end = Math.max(end, start + executorDuration(s.executor) + (withGrace ? gracefulStopOf(s.executor) : 0));
  }
  return end;
}

/** The planned VUs (closed models) or iteration rate (open models) of each scenario over time. */
export function loadProfile(scenarios: Scenario[], resolution = 120): { duration: number; series: ProfileSeries[] } {
  const duration = testDuration(scenarios);
  const step = Math.max(duration / resolution, 0.5);
  const series = scenarios.map((s): ProfileSeries => {
    const open = EXECUTOR_META[s.executor.type].model === 'open';
    const start = Math.max(0, s.executor.startTime ?? 0);
    const value = (t: number) => (open ? arrivalRateAt(s.executor, t - start) : targetVusAt(s.executor, t - start));
    const times = new Set<number>([0, duration]);
    for (let t = 0; t <= duration; t += step) times.add(Math.round(t * 100) / 100);
    // Stage boundaries make ramps exact.
    let at = start;
    times.add(start);
    for (const st of s.executor.stages ?? []) {
      at += st.duration;
      times.add(at);
    }
    times.add(start + executorDuration(s.executor));
    const points = [...times]
      .filter((t) => t >= 0 && t <= duration)
      .sort((a, b) => a - b)
      .map((t): [number, number] => [t, Math.round(value(Math.min(t, duration - 1e-6)) * 100) / 100]);
    return { scenario: s.name, unit: open ? 'rps' : 'vus', points };
  });
  return { duration, series };
}

function countHttpSteps(steps: FlowStep[]): number {
  let n = 0;
  for (const s of steps) {
    if (s.kind === 'http') n++;
    else if (s.kind === 'group') n += countHttpSteps(s.steps);
  }
  return n;
}

/** VUs, peak request rate (open models only) and seconds of load a test plans. */
export function planTotals(scenarios: Scenario[]): { vus: number; rps: number | null; durationSec: number; httpSteps: number } {
  let vus = 0;
  let rps: number | null = null;
  let httpSteps = 0;
  for (const s of scenarios) {
    vus += maxVusOf(s.executor);
    const steps = countHttpSteps(s.flow);
    httpSteps += steps;
    const rate = peakArrivalRate(s.executor);
    if (rate !== null) rps = (rps ?? 0) + rate * Math.max(1, steps);
  }
  return { vus, rps, durationSec: testDuration(scenarios), httpSteps };
}

// ---------------------------------------------------------------- run overrides

/** What a run (CI, the Run dialog) may change without editing the test. */
export interface RunOverrides {
  baseUrl?: string;
  /** Merged over the test's variables. */
  variables?: Record<string, string>;
  /** Scales closed-model and iteration scenarios so their VUs add up to about this many (open models when there are none). */
  vus?: number;
  /** Scales open-model scenarios so their peak iteration rates add up to this (per second). */
  rate?: number;
  /** Seconds of load: the whole plan is stretched or squeezed to this length, keeping its shape. */
  duration?: number;
  locations?: string[];
  version?: string;
  commit?: string;
  note?: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The config a run uses: the test's config with the overrides applied (pure, for previews too). */
export function applyOverrides(config: LoadTestConfig, o: RunOverrides | null | undefined): LoadTestConfig {
  const out: LoadTestConfig = {
    ...config,
    variables: { ...config.variables, ...(o?.variables ?? {}) },
    scenarios: config.scenarios.map((s) => ({ ...s, executor: { ...s.executor, stages: s.executor.stages?.map((st) => ({ ...st })) } })),
  };
  if (!o) return out;
  if (o.baseUrl) out.baseUrl = o.baseUrl;
  const isOpen = (ex: ExecutorConfig) => EXECUTOR_META[ex.type].model === 'open';
  if (o.vus !== undefined && o.vus > 0) {
    const closed = out.scenarios.filter((s) => !isOpen(s.executor));
    const targets = closed.length ? closed : out.scenarios;
    const total = targets.reduce((n, s) => n + maxVusOf(s.executor), 0);
    const f = total > 0 ? o.vus / total : 1;
    const scale = (n: number | undefined, min = 0) => Math.max(min, Math.round((n ?? 0) * f));
    for (const s of targets) {
      const ex = s.executor;
      if (ex.type === 'ramping-vus') {
        ex.startVUs = scale(ex.startVUs);
        ex.stages = (ex.stages ?? []).map((st) => ({ duration: st.duration, target: st.target > 0 ? scale(st.target, 1) : 0 }));
      } else if (isOpen(ex)) {
        ex.maxVUs = scale(ex.maxVUs ?? ex.preAllocatedVUs ?? 1, 1);
        ex.preAllocatedVUs = Math.min(ex.maxVUs, scale(ex.preAllocatedVUs ?? 1, 1));
      } else {
        ex.vus = scale(ex.vus ?? 1, 1);
      }
    }
  }
  if (o.rate !== undefined && o.rate > 0) {
    const open = out.scenarios.filter((s) => isOpen(s.executor));
    const total = open.reduce((n, s) => n + (peakArrivalRate(s.executor) ?? 0), 0);
    const f = total > 0 ? o.rate / total : 1;
    for (const { executor: ex } of open) {
      if (ex.type === 'constant-arrival-rate') ex.rate = round2((ex.rate ?? 0) * f);
      else {
        ex.startRate = round2((ex.startRate ?? 0) * f);
        ex.stages = (ex.stages ?? []).map((st) => ({ duration: st.duration, target: round2(st.target * f) }));
      }
    }
  }
  if (o.duration !== undefined && o.duration > 0) {
    const total = testDuration(out.scenarios);
    const g = total > 0 ? o.duration / total : 1;
    for (const { executor: ex } of out.scenarios) {
      if (ex.startTime) ex.startTime = round2(ex.startTime * g);
      switch (ex.type) {
        case 'constant-vus':
        case 'constant-arrival-rate':
          ex.duration = round2((ex.duration ?? 0) * g);
          break;
        case 'ramping-vus':
        case 'ramping-arrival-rate':
          ex.stages = (ex.stages ?? []).map((st) => ({ duration: round2(st.duration * g), target: st.target }));
          break;
        default:
          ex.maxDuration = round2(executorDuration(ex) * g);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- templates

export const TEMPLATE_IDS = ['smoke', 'average', 'stress', 'spike', 'soak', 'breakpoint'] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export const TEMPLATES: Record<TemplateId, { label: string; description: string; executor: (vus: number) => ExecutorConfig; thresholds: ThresholdSpec[] }> = {
  smoke: {
    label: 'Smoke',
    description: 'A couple of VUs for a minute: does the flow work at all?',
    executor: () => ({ type: 'constant-vus', vus: 2, duration: 60, gracefulStop: 10 }),
    thresholds: [
      { metric: 'http_req_failed', condition: 'rate<0.01' },
      { metric: 'http_req_duration', condition: 'p(95)<1000' },
    ],
  },
  average: {
    label: 'Average load',
    description: 'Ramp to a normal day’s traffic, hold it, ramp down.',
    executor: (vus) => ({
      type: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: 300, target: vus },
        { duration: 1800, target: vus },
        { duration: 300, target: 0 },
      ],
      gracefulRampDown: 30,
    }),
    thresholds: [
      { metric: 'http_req_failed', condition: 'rate<0.01' },
      { metric: 'http_req_duration', condition: 'p(95)<500' },
      { metric: 'checks', condition: 'rate>0.99' },
    ],
  },
  stress: {
    label: 'Stress',
    description: 'Push to roughly twice the normal load and hold it.',
    executor: (vus) => ({
      type: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: 600, target: vus * 2 },
        { duration: 1800, target: vus * 2 },
        { duration: 300, target: 0 },
      ],
      gracefulRampDown: 30,
    }),
    thresholds: [
      { metric: 'http_req_failed', condition: 'rate<0.05' },
      { metric: 'http_req_duration', condition: 'p(95)<1500' },
    ],
  },
  spike: {
    label: 'Spike',
    description: 'A sudden surge to many times the normal load, then back to nothing.',
    executor: (vus) => ({
      type: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: 120, target: vus * 10 },
        { duration: 60, target: 0 },
      ],
      gracefulRampDown: 10,
    }),
    thresholds: [{ metric: 'http_req_failed', condition: 'rate<0.1' }],
  },
  soak: {
    label: 'Soak',
    description: 'Normal load for hours, to find leaks and slow degradation.',
    executor: (vus) => ({
      type: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: 300, target: vus },
        { duration: 8 * 3600, target: vus },
        { duration: 300, target: 0 },
      ],
      gracefulRampDown: 30,
    }),
    thresholds: [
      { metric: 'http_req_failed', condition: 'rate<0.01' },
      { metric: 'http_req_duration', condition: 'p(95)<500' },
    ],
  },
  breakpoint: {
    label: 'Breakpoint',
    description: 'Increase the arrival rate until something breaks (stops on the first failed threshold).',
    executor: (vus) => ({
      type: 'ramping-arrival-rate',
      startRate: 1,
      timeUnit: 1,
      preAllocatedVUs: Math.max(5, vus),
      maxVUs: Math.max(50, vus * 10),
      stages: [{ duration: 1800, target: Math.max(100, vus * 20) }],
    }),
    thresholds: [
      { metric: 'http_req_failed', condition: 'rate<0.05', abortOnFail: true, delayAbortEval: 10 },
      { metric: 'http_req_duration', condition: 'p(95)<2000', abortOnFail: true, delayAbortEval: 10 },
    ],
  },
};

// ---------------------------------------------------------------- breaking point

/** A stepped open-model run that raises the arrival rate until a threshold breaks. */
export interface BreakpointOptions {
  /** Iterations per second of the first step. */
  startRate: number;
  /** Added per step. */
  stepRate: number;
  /** Seconds each step holds its rate. */
  stepDuration: number;
  /** The last step's rate. */
  maxRate: number;
  /** Seconds to ramp between steps (default 5, at least 1). */
  rampDuration?: number;
  /** VUs the executor may grow to (default: enough for 2 s iterations at the top rate). */
  maxVUs?: number;
}

export const DEFAULT_BREAKPOINT: BreakpointOptions = { startRate: 10, stepRate: 10, stepDuration: 30, maxRate: 100, rampDuration: 5 };
export const MAX_BREAKPOINT_STEPS = 50;

/** The hold windows of a breakpoint plan, in seconds since the start. */
export function breakpointSteps(o: BreakpointOptions): Array<{ target: number; from: number; to: number }> {
  const ramp = Math.max(1, o.rampDuration ?? 5);
  const hold = Math.max(5, o.stepDuration);
  const out: Array<{ target: number; from: number; to: number }> = [];
  let at = 0;
  for (let rate = Math.max(0.1, o.startRate); rate <= o.maxRate + 1e-9 && out.length < MAX_BREAKPOINT_STEPS; rate += Math.max(0.1, o.stepRate)) {
    at += ramp;
    out.push({ target: Math.round(rate * 100) / 100, from: at, to: at + hold });
    at += hold;
  }
  return out;
}

export function breakpointErrors(o: BreakpointOptions): string[] {
  const errors: string[] = [];
  if (!(o.startRate > 0)) errors.push('The start rate must be above 0');
  if (!(o.stepRate > 0)) errors.push('The step must be above 0');
  if (!(o.stepDuration >= 5)) errors.push('Each step must hold for at least 5 seconds');
  if (!(o.maxRate >= o.startRate)) errors.push('The top rate must be at least the start rate');
  if (o.stepRate > 0 && o.maxRate >= o.startRate && Math.floor((o.maxRate - o.startRate) / o.stepRate) + 1 > MAX_BREAKPOINT_STEPS) {
    errors.push(`At most ${MAX_BREAKPOINT_STEPS} steps`);
  }
  return errors;
}

/**
 * The config of a breakpoint run: the test's first scenario (its flow, data and options) driven by a
 * ramping arrival rate that climbs in steps. Thresholds are judged per step; the run stops at the
 * first step that breaks one.
 */
export function breakpointConfig(config: LoadTestConfig, o: BreakpointOptions): LoadTestConfig {
  const first = config.scenarios.find((s) => !s.browser) ?? config.scenarios[0];
  if (!first) return config;
  const stages: Stage[] = [];
  let prevEnd = 0;
  for (const step of breakpointSteps(o)) {
    stages.push({ duration: step.from - prevEnd, target: step.target });
    prevEnd = step.to;
    stages.push({ duration: step.to - step.from, target: step.target });
  }
  const auto = Math.ceil(o.maxRate * 2);
  const maxVUs = Math.max(1, Math.round(o.maxVUs ?? (typeof config.script === 'string' ? Math.min(MAX_SCRIPT_VUS, auto) : auto)));
  return {
    ...config,
    scenarios: [
      {
        ...first,
        name: first.name,
        executor: {
          type: 'ramping-arrival-rate',
          startRate: 0,
          timeUnit: 1,
          stages,
          preAllocatedVUs: Math.min(maxVUs, Math.max(1, Math.ceil(o.startRate))),
          maxVUs,
          gracefulStop: 10,
        },
      },
    ],
  };
}

// ---------------------------------------------------------------- comparison

export interface MetricDelta {
  key: string;
  label: string;
  unit: 'ms' | '%' | '/s' | '';
  base: number | null;
  current: number | null;
  /** Relative change (0.12 = +12%), null when either side is missing. */
  change: number | null;
  /** Higher is worse (latency, errors) or better (throughput). */
  better: 'lower' | 'higher';
  regression: boolean;
  improvement: boolean;
}

/** Changes worse than this are flagged as regressions in comparisons. */
export const REGRESSION_TOLERANCE = 0.1;

function delta(key: string, label: string, unit: MetricDelta['unit'], better: MetricDelta['better'], base: number | null | undefined, current: number | null | undefined, absFloor = 0): MetricDelta {
  const b = base ?? null;
  const c = current ?? null;
  const change = b === null || c === null ? null : b === 0 ? (c === 0 ? 0 : null) : (c - b) / Math.abs(b);
  const worse = b !== null && c !== null && (better === 'lower' ? c - b > absFloor : b - c > absFloor);
  const regression = change !== null ? worse && Math.abs(change) > REGRESSION_TOLERANCE : worse;
  const improvement = change !== null && !worse && Math.abs(change) > REGRESSION_TOLERANCE;
  return { key, label, unit, base: b, current: c, change, better, regression, improvement };
}

/** Headline deltas between a run and its baseline. Error rates use percentage points (> 0.5 pt is a regression). */
export function compareSummaries(base: RunSummary, current: RunSummary): MetricDelta[] {
  return [
    delta('p95', 'p95 latency', 'ms', 'lower', base.timings.duration.p95, current.timings.duration.p95, 1),
    delta('p99', 'p99 latency', 'ms', 'lower', base.timings.duration.p99, current.timings.duration.p99, 1),
    delta('avg', 'Average latency', 'ms', 'lower', base.timings.duration.avg, current.timings.duration.avg, 1),
    delta('waiting', 'TTFB p95', 'ms', 'lower', base.timings.waiting.p95, current.timings.waiting.p95, 1),
    delta('rps', 'Throughput', '/s', 'higher', base.rps, current.rps),
    { ...delta('failRate', 'Error rate', '%', 'lower', base.failRate * 100, current.failRate * 100, 0.5), change: null },
    { ...delta('checks', 'Checks passing', '%', 'higher', (base.checks.rate ?? 1) * 100, (current.checks.rate ?? 1) * 100, 0.5), change: null },
    delta('iterations', 'Iterations', '', 'higher', base.iterations, current.iterations),
  ].map((d) => (d.change === null && d.unit === '%' ? { ...d, regression: d.base !== null && d.current !== null && (d.better === 'lower' ? d.current - d.base > 0.5 : d.base - d.current > 0.5) } : d));
}

export interface StepDelta {
  key: string;
  name: string;
  group: string;
  scenario: string;
  method: string;
  base: { reqs: number; rps: number; p95: number | null; failRate: number } | null;
  current: { reqs: number; rps: number; p95: number | null; failRate: number } | null;
  /** Relative p95 change. */
  change: number | null;
  regression: boolean;
}

export interface RunComparison {
  run: RunListItem;
  baseline: RunListItem;
  deltas: MetricDelta[];
  steps: StepDelta[];
  thresholds: Array<{ metric: string; condition: string; base: ThresholdResult | null; current: ThresholdResult | null }>;
  regressions: number;
}

/** Per-step p95 and error deltas, matched by step key (falling back to scenario, group and name). */
export function compareSteps(base: RunSummary, current: RunSummary): StepDelta[] {
  const id = (s: StepSummary) => `${s.scenario}\u0000${s.group}\u0000${s.name}\u0000${s.method}`;
  const pick = (s: StepSummary | undefined) => (s ? { reqs: s.reqs, rps: s.rps, p95: s.duration.p95, failRate: s.failRate } : null);
  const baseByKey = new Map(base.steps.map((s) => [s.key, s]));
  const baseById = new Map(base.steps.map((s) => [id(s), s]));
  const used = new Set<StepSummary>();
  const out: StepDelta[] = [];
  for (const cur of current.steps) {
    const b = baseByKey.get(cur.key) ?? baseById.get(id(cur));
    if (b) used.add(b);
    const bp = b?.duration.p95 ?? null;
    const cp = cur.duration.p95;
    const change = bp !== null && cp !== null && bp > 0 ? (cp - bp) / bp : null;
    const regression = (change !== null && change > REGRESSION_TOLERANCE && cp! - bp! > 1) || (b ? cur.failRate - b.failRate > 0.005 : false);
    out.push({ key: cur.key, name: cur.name, group: cur.group, scenario: cur.scenario, method: cur.method, base: pick(b), current: pick(cur), change, regression });
  }
  for (const b of base.steps) {
    if (!used.has(b)) out.push({ key: b.key, name: b.name, group: b.group, scenario: b.scenario, method: b.method, base: pick(b), current: null, change: null, regression: false });
  }
  return out;
}

// ---------------------------------------------------------------- misc

/** A short random id for flow steps (stable keys in editors and breakdowns). */
export function newStepId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  stopped: 'Stopped',
  aborted: 'Aborted',
  error: 'Error',
};

/** Every flow step, depth first, with its group path ("" at the top level, "::Checkout" in a group). */
export function walkSteps(steps: FlowStep[], group = ''): Array<{ step: Exclude<FlowStep, GroupStep>; group: string }> {
  const out: Array<{ step: Exclude<FlowStep, GroupStep>; group: string }> = [];
  for (const s of steps) {
    if (s.kind === 'group') out.push(...walkSteps(s.steps, `${group}::${s.name}`));
    else out.push({ step: s, group });
  }
  return out;
}

// ---------------------------------------------------------------- validation

/** Inline CSV data travels with every task (2 MB payload limit), so data files are capped. */
export const MAX_DATA_BYTES = 1_500_000;
export const MAX_SCENARIOS = 20;
export const MAX_STEPS = 200;
export const MAX_BROWSER_VUS = 5;

/** What is wrong with an executor's settings (empty when it is valid). */
export function executorErrors(ex: ExecutorConfig): string[] {
  const errors: string[] = [];
  const positive = (v: number | undefined) => typeof v === 'number' && Number.isFinite(v) && v > 0;
  const atLeastOne = (v: number | undefined) => typeof v === 'number' && Number.isFinite(v) && v >= 1;
  if (!EXECUTOR_TYPES.includes(ex.type)) return [`Unknown executor "${String(ex.type)}"`];
  if (ex.startTime !== undefined && !(ex.startTime >= 0)) errors.push('Start time must be 0 or more seconds');
  if (ex.gracefulStop !== undefined && !(ex.gracefulStop >= 0)) errors.push('Graceful stop must be 0 or more seconds');
  if (ex.timeUnit !== undefined && !positive(ex.timeUnit)) errors.push('Time unit must be more than 0 seconds');
  const stages = ex.stages ?? [];
  switch (ex.type) {
    case 'constant-vus':
      if (!atLeastOne(ex.vus)) errors.push('Set at least 1 VU');
      if (!positive(ex.duration)) errors.push('Set a duration');
      break;
    case 'ramping-vus':
    case 'ramping-arrival-rate':
      if (!stages.length) errors.push('Add at least one stage');
      if (stages.some((s) => !(s.duration >= 0) || !(s.target >= 0))) errors.push('Stage durations and targets must be 0 or more');
      if (stages.length && !(executorDuration(ex) > 0)) errors.push('The stages must last longer than 0 seconds');
      if (ex.type === 'ramping-vus' && maxVusOf(ex) < 1) errors.push('At least one stage needs a target above 0 VUs');
      if (ex.type === 'ramping-arrival-rate' && !((peakArrivalRate(ex) ?? 0) > 0)) errors.push('At least one stage needs a rate above 0');
      break;
    case 'constant-arrival-rate':
      if (!positive(ex.rate)) errors.push('Set a rate above 0');
      if (!positive(ex.duration)) errors.push('Set a duration');
      break;
    case 'per-vu-iterations':
    case 'shared-iterations':
      if (!atLeastOne(ex.vus)) errors.push('Set at least 1 VU');
      if (!atLeastOne(ex.iterations)) errors.push('Set at least 1 iteration');
      if (ex.maxDuration !== undefined && !positive(ex.maxDuration)) errors.push('Max duration must be more than 0 seconds');
      break;
  }
  if (EXECUTOR_META[ex.type].model === 'open') {
    if (!atLeastOne(ex.preAllocatedVUs)) errors.push('Pre-allocate at least 1 VU');
    if (ex.maxVUs !== undefined && ex.preAllocatedVUs !== undefined && ex.maxVUs < ex.preAllocatedVUs) errors.push('Max VUs must be at least the pre-allocated VUs');
  }
  return errors;
}

/** Everything that keeps a test from running, as sentences for the editor and the API. */
export function configErrors(config: LoadTestConfig): string[] {
  const errors: string[] = [];
  const script = typeof config.script === 'string';
  if (config.baseUrl && !/^https?:\/\/[^/\s]+/i.test(config.baseUrl)) errors.push('The base URL must start with http:// or https://');
  if (script && !config.script!.trim()) errors.push('Paste a k6 script');
  if (!config.scenarios.length) errors.push(script ? 'The script has no scenarios' : 'Add at least one scenario');
  if (config.scenarios.length > MAX_SCENARIOS) errors.push(`A test has at most ${MAX_SCENARIOS} scenarios`);
  const names = new Set<string>();
  for (const s of config.scenarios) {
    const label = `Scenario "${s.name || 'untitled'}"`;
    if (!s.name?.trim()) errors.push('Every scenario needs a name');
    else if (names.has(s.name)) errors.push(`Two scenarios are named "${s.name}"`);
    names.add(s.name);
    for (const e of executorErrors(s.executor)) errors.push(`${label}: ${e}`);
    if (script) {
      if (s.browser || s.data) errors.push(`${label}: script tests don't use browser VUs or data bindings (use open() in the script)`);
      if (maxVusOf(s.executor) > MAX_SCRIPT_VUS) errors.push(`${label}: script tests run at most ${MAX_SCRIPT_VUS} VUs per location`);
      continue;
    }
    const steps = walkSteps(s.flow ?? []);
    if (steps.length > MAX_STEPS) errors.push(`${label} has more than ${MAX_STEPS} steps`);
    if (!steps.some(({ step }) => step.kind !== 'sleep')) errors.push(`${label} has no requests`);
    for (const { step } of steps) {
      if (step.kind === 'sleep') continue;
      if (!step.url?.trim()) errors.push(`${label}: step "${step.name}" has no URL`);
      else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(step.url) && !step.url.startsWith('{{') && !config.baseUrl) {
        errors.push(`${label}: step "${step.name}" uses a path, so the test needs a base URL`);
      }
      if (step.kind === 'browser' && !s.browser) errors.push(`${label}: browser steps need a browser scenario`);
    }
    if (s.browser && maxVusOf(s.executor) > MAX_BROWSER_VUS) errors.push(`${label}: browser scenarios run at most ${MAX_BROWSER_VUS} VUs`);
    if (s.data && !config.dataFiles.some((f) => f.name === s.data!.file)) errors.push(`${label} uses data file "${s.data.file}", which the test doesn't have`);
  }
  for (const t of config.thresholds) {
    try {
      parseThreshold(t);
    } catch (err) {
      errors.push(`Threshold ${t.metric} ${t.condition}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const dataBytes = config.dataFiles.reduce((n, f) => n + new TextEncoder().encode(f.content).length, 0);
  if (dataBytes > MAX_DATA_BYTES) errors.push(`Data files add up to ${(dataBytes / 1e6).toFixed(1)} MB; the limit is ${MAX_DATA_BYTES / 1e6} MB`);
  return errors;
}
