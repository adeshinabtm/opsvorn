// Multistep API tests: requests, network checks (TCP, DNS, TLS, ping), waits and subtests run in
// order and share variables (globals, test variables, values extracted from earlier responses). Steps
// can retry, be non-critical, or let the test continue after a failure. Every request carries a
// traceparent whose parent-id is the step's synthetic span, so the backend trace hangs under the test
// in APM (telemetry/traces/synthetic.ts).
import { performance } from 'node:perf_hooks';
import { newTraceparent } from '../lib/crypto';
import { interpolate, type TemplateFunctions } from '../lib/template';
import type {
  ApiAssertion,
  ApiConfig,
  ApiStep,
  Assertion,
  AssertionOperator,
  AssertionResult,
  CheckOutcome,
  Extraction,
  StepRequestInfo,
  SyntheticDetails,
  SyntheticSpan,
  SyntheticStepResult,
  TestOverrides,
  Timings,
} from '../shared/types';
import { PROTOCOL_LABELS, coerceProtocolCheck, protocolTarget } from '../shared/synthetics';
import { emptyEnv, resolveEnv, type SyntheticsEnv } from '../telemetry/synthetics/env';
import { CookieJar, oauthToken, synthRequest, type SynthResponse } from '../telemetry/synthetics/http';
import { parseSchema, validate as validateJsonSchema, type SchemaError } from '../telemetry/synthetics/jsonschema';
import { MASK, maskText } from '../telemetry/synthetics/secrets';
import { totpCode } from '../telemetry/synthetics/totp';
import { evaluateAssertions, extractValues, statusMatches, truncate } from './assertions';
import { timeoutText } from '../lib/util';

export type ApiOverrides = Pick<TestOverrides, 'startUrl' | 'startUrlSubstitution' | 'variables' | 'headers' | 'cookies'>;

export interface SyntheticIds {
  testId?: string;
  resultId?: string;
  location?: string;
}

/** The synthetics ids of a scheduled run: the monitor is the test. */
export const scheduledIds = (ctx: { monitorId?: string; locationId?: string }): SyntheticIds | undefined =>
  ctx.monitorId ? { testId: ctx.monitorId, ...(ctx.locationId ? { location: ctx.locationId } : {}) } : undefined;

export interface ApiRunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  env?: SyntheticsEnv;
  overrides?: ApiOverrides;
  synthetics?: SyntheticIds;
  /** Called after each step (live progress of on-demand and CI runs). */
  onStep?: (index: number, result: SyntheticStepResult) => void;
}

/** Shared by the steps of one run (and by the `http` steps of a browser test). */
export interface ApiRunState {
  vars: Record<string, string>;
  fns: TemplateFunctions;
  secrets: Set<string>;
  jar: CookieJar;
  env: SyntheticsEnv;
  deadline: number;
  timeoutMs: number;
  signal?: AbortSignal;
  overrides?: ApiOverrides;
  synthetics?: SyntheticIds;
  traceId: string;
  startUs: number;
  t0: number;
  spans: SyntheticSpan[];
  /** Values extracted during the run (secure ones masked). */
  extracted: Record<string, string>;
  /** Origin of the first request: `overrides.startUrl` replaces it. */
  firstOrigin?: string;
}

export interface ApiRunResult {
  outcome: CheckOutcome & { details: SyntheticDetails };
  state: ApiRunState;
}

const DEFAULT_ASSERTION: ApiAssertion = { source: 'status', operator: 'lt', target: 400 };
const MAX_SUBTEST_DEPTH = 2;
const REQUEST_BODY_LIMIT = 4000;
const RESPONSE_BODY_LIMIT = 4000;
const FAILED_RESPONSE_BODY_LIMIT = 16_000;

export function templateFunctions(env: SyntheticsEnv): TemplateFunctions {
  return {
    totp: ([name]) => {
      const spec = name ? env.totp[name] : undefined;
      if (!spec) throw new Error(`Unknown TOTP variable ${name}`);
      return totpCode(spec);
    },
  };
}

/** Variables visible to a run: globals, then the test's own (in order), then CI overrides. */
export function initialVariables(env: SyntheticsEnv, testVars: Record<string, string> | undefined, overrides: Record<string, string> | undefined, fns: TemplateFunctions) {
  const vars: Record<string, string> = { ...env.variables };
  for (const [k, v] of Object.entries(testVars ?? {})) vars[k] = interpolate(String(v), vars, fns);
  for (const [k, v] of Object.entries(overrides ?? {})) vars[k] = interpolate(String(v), vars, fns);
  return vars;
}

export function createApiState(opts: {
  timeoutMs: number;
  signal?: AbortSignal;
  env?: SyntheticsEnv;
  overrides?: ApiOverrides;
  synthetics?: SyntheticIds;
  vars?: Record<string, string>;
  testVariables?: Record<string, string>;
  jar?: CookieJar;
  secrets?: Set<string>;
  traceId?: string;
}): ApiRunState {
  const env = opts.env ?? emptyEnv();
  const fns = templateFunctions(env);
  const jar = opts.jar ?? new CookieJar();
  if (opts.overrides?.cookies && !opts.jar) jar.addAll(opts.overrides.cookies);
  const secrets = opts.secrets ?? new Set(env.secrets.filter(Boolean));
  return {
    vars: opts.vars ?? initialVariables(env, opts.testVariables, opts.overrides?.variables, fns),
    fns,
    secrets,
    jar,
    env,
    deadline: performance.now() + opts.timeoutMs,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    overrides: opts.overrides,
    synthetics: opts.synthetics,
    traceId: opts.traceId ?? newTraceparent().traceId,
    startUs: Date.now() * 1000,
    t0: performance.now(),
    spans: [],
    extracted: {},
  };
}

export const maskWith = (state: Pick<ApiRunState, 'secrets'>) => (text: string) => maskText(text, [...state.secrets]);

/** Masks credentials in request or response headers for display. */
export function maskHeaders(headers: Record<string, string>, mask: (t: string) => string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (key === 'authorization' || key === 'proxy-authorization') out[k] = `${v.split(' ')[0]} ${MASK}`;
    else if (key === 'cookie') out[k] = v.replace(/=([^;]*)/g, `=${MASK}`);
    else if (key === 'set-cookie') out[k] = v.replace(/(^|,\s*)([^=;,\s]+)=([^;]*)/g, `$1$2=${MASK}`);
    else out[k] = mask(v);
  }
  return out;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

const UNRESOLVED_RE = /\{\{\s*([^{}]+?)\s*\}\}/;

/** Interpolates a value that must not keep unresolved placeholders (URLs, headers, credentials). */
export function strict(state: Pick<ApiRunState, 'vars' | 'fns'>, text: string, what: string): string {
  const out = interpolate(text, state.vars, state.fns);
  const left = UNRESOLVED_RE.exec(out);
  if (left) throw new Error(`Undefined variable {{ ${left[1]} }} in ${what}`);
  return out;
}

/** CI overrides: the start-URL substitution, then the start URL's origin for requests to the first origin. */
export function applyUrlOverrides(raw: string, state: ApiRunState): string {
  let url = raw;
  const sub = state.overrides?.startUrlSubstitution;
  if (sub?.pattern) {
    let re: RegExp;
    try {
      re = new RegExp(sub.pattern);
    } catch {
      throw new Error(`Invalid URL substitution pattern /${sub.pattern}/`);
    }
    url = url.replace(re, sub.replacement);
  }
  const start = state.overrides?.startUrl;
  if (start) {
    const u = new URL(url);
    const s = new URL(start);
    state.firstOrigin ??= u.origin;
    if (u.origin === state.firstOrigin) {
      u.protocol = s.protocol;
      u.host = s.host;
      url = u.toString();
    }
  }
  return url;
}

function buildBody(step: ApiStep, state: ApiRunState, headers: Record<string, string>): string | undefined {
  const interp = (t: string) => interpolate(t, state.vars, state.fns);
  const setType = (type: string) => {
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = type;
  };
  const kind = step.bodyType ?? (step.body ? 'auto' : 'none');
  switch (kind) {
    case 'none':
      return undefined;
    case 'form': {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(step.form ?? {})) form.append(interp(k), interp(v));
      setType('application/x-www-form-urlencoded');
      return form.toString();
    }
    case 'json':
      setType('application/json');
      return interp(step.body ?? '');
    case 'raw':
      setType('text/plain');
      return interp(step.body ?? '');
    default: {
      const body = interp(step.body ?? '');
      setType(/^\s*[[{]/.test(body) ? 'application/json' : 'text/plain');
      return body;
    }
  }
}

const OP_LABEL: Record<AssertionOperator, string> = {
  eq: '=',
  neq: '≠',
  lt: '<',
  lte: '≤',
  gt: '>',
  gte: '≥',
  contains: 'contains',
  not_contains: 'does not contain',
  matches: 'matches',
  exists: 'exists',
  not_exists: 'does not exist',
};

function compareNumber(op: AssertionOperator, actual: number | undefined, target: unknown): boolean {
  if (op === 'exists') return actual !== undefined;
  if (op === 'not_exists') return actual === undefined;
  const y = Number(target);
  if (actual === undefined || !Number.isFinite(y)) return false;
  switch (op) {
    case 'eq':
      return actual === y;
    case 'neq':
      return actual !== y;
    case 'lt':
      return actual < y;
    case 'lte':
      return actual <= y;
    case 'gt':
      return actual > y;
    case 'gte':
      return actual >= y;
    default:
      return false;
  }
}

export function evaluateApiAssertions(
  list: ApiAssertion[],
  res: Pick<SynthResponse, 'statusCode' | 'headers' | 'body' | 'size' | 'timings'>,
  latencyMs: number,
  interp: (t: string) => string,
): AssertionResult[] {
  const ctx = { statusCode: res.statusCode, headers: res.headers, body: res.body, latencyMs };
  return list.map((raw): AssertionResult => {
    const a: ApiAssertion = { ...raw, target: typeof raw.target === 'string' && raw.source !== 'json_schema' ? interp(raw.target) : raw.target };
    const assertion = a as unknown as Assertion;
    if (a.source === 'body_size' || a.source === 'timing') {
      const actual = a.source === 'body_size' ? res.size : res.timings[(a.property ?? 'total') as keyof Timings];
      const passed = compareNumber(a.operator, actual, a.target);
      const subject = a.source === 'body_size' ? 'body size' : `${a.property ?? 'total'} time`;
      const needsTarget = a.operator !== 'exists' && a.operator !== 'not_exists';
      const message = `${subject} ${OP_LABEL[a.operator]}${needsTarget ? ` ${a.target ?? ''}` : ''}${passed ? '' : ` (actual: ${actual ?? 'missing'})`}`;
      return { assertion, passed, actual, message };
    }
    if (a.source === 'json_schema') {
      let errors: SchemaError[];
      let notJson = false;
      try {
        const json = JSON.parse(res.body);
        errors = validateJsonSchema(parseSchema(a.target), json);
      } catch (err) {
        notJson = !(err as Error).message.startsWith('Invalid JSON Schema');
        errors = [{ path: '$', message: notJson ? 'the body is not JSON' : (err as Error).message }];
      }
      const wantValid = a.operator !== 'neq' && a.operator !== 'not_contains';
      const passed = wantValid ? errors.length === 0 : errors.length > 0 && !notJson;
      const detail = errors
        .slice(0, 3)
        .map((e) => `${e.path} ${e.message}`)
        .join('; ');
      const message = wantValid
        ? passed
          ? 'body matches the JSON schema'
          : `body does not match the JSON schema: ${detail}`
        : passed
          ? 'body does not match the JSON schema'
          : 'body matches the JSON schema';
      return { assertion, passed, actual: errors.length ? errors.slice(0, 10) : undefined, message };
    }
    return evaluateAssertions([assertion], ctx)[0]!;
  });
}

function extractOne(ex: Extraction, res: SynthResponse, jar: CookieJar, latencyMs: number): string | undefined {
  if (ex.source === 'cookie') {
    const name = ex.path?.trim() || ex.name;
    for (const c of res.setCookies) {
      const pair = c.split(';')[0]!;
      const i = pair.indexOf('=');
      if (i > 0 && pair.slice(0, i).trim() === name) return pair.slice(i + 1).trim();
    }
    return jar.get(name);
  }
  return extractValues([ex], { statusCode: res.statusCode, headers: res.headers, body: res.body, latencyMs })[ex.name];
}

const round = (n: number) => Math.round(n);

/** Runs one request step once: request, assertions and extraction. */
async function attemptRequest(step: ApiStep, state: ApiRunState): Promise<SyntheticStepResult> {
  const mask = maskWith(state);
  const started = performance.now();
  const stepTrace = newTraceparent(state.traceId);
  const method = (step.method ?? 'GET').toUpperCase();
  let url = step.url ?? '';
  let request: StepRequestInfo | undefined;
  const span = (statusCode: number | undefined, error: string | undefined): SyntheticSpan => ({
    spanId: stepTrace.spanId,
    name: step.name,
    method,
    url: mask(url),
    statusCode,
    error,
    startUs: state.startUs + Math.round((started - state.t0) * 1000),
    durationUs: Math.round((performance.now() - started) * 1000),
  });
  try {
    url = applyUrlOverrides(strict(state, step.url ?? '', 'the URL'), state);
    if (step.query && Object.keys(step.query).length) {
      const u = new URL(url);
      for (const [k, v] of Object.entries(step.query)) u.searchParams.append(strict(state, k, 'a query parameter'), strict(state, v, `query parameter ${k}`));
      url = u.toString();
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(step.headers ?? {})) headers[strict(state, k, 'a header name').toLowerCase()] = strict(state, v, `header ${k}`);
    for (const [k, v] of Object.entries(state.overrides?.headers ?? {})) headers[k.toLowerCase()] = strict(state, v, `header ${k}`);

    let digest: { username: string; password: string } | undefined;
    const auth = step.auth;
    const remainingMs = () => Math.round(state.deadline - performance.now());
    if (auth && auth.type !== 'none') {
      const username = strict(state, auth.username ?? '', 'the username');
      const password = strict(state, auth.password ?? '', 'the password');
      if (auth.type === 'basic') {
        state.secrets.add(password);
        headers.authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
      } else if (auth.type === 'digest') {
        state.secrets.add(password);
        digest = { username, password };
      } else if (auth.type === 'bearer') {
        const token = strict(state, auth.token ?? '', 'the bearer token');
        state.secrets.add(token);
        headers.authorization = `Bearer ${token}`;
      } else if (auth.type === 'oauth2') {
        const clientSecret = strict(state, auth.clientSecret ?? '', 'the client secret');
        state.secrets.add(clientSecret);
        const { token } = await oauthToken(
          {
            tokenUrl: applyUrlOverrides(strict(state, auth.tokenUrl ?? '', 'the token URL'), { ...state, overrides: { ...state.overrides, startUrl: undefined } }),
            clientId: strict(state, auth.clientId ?? '', 'the client id'),
            clientSecret,
            scope: auth.scope ? strict(state, auth.scope, 'the scope') : undefined,
            audience: auth.audience ? strict(state, auth.audience, 'the audience') : undefined,
            clientAuth: auth.clientAuth,
            ignoreTls: step.ignoreTls,
          },
          { timeoutMs: Math.max(remainingMs(), 1), signal: state.signal },
        );
        state.secrets.add(token);
        headers.authorization = `Bearer ${token}`;
      }
    }
    if (!('traceparent' in headers)) headers.traceparent = stepTrace.header;
    if (state.synthetics?.testId) headers['x-opsvorn-synthetics-test-id'] = state.synthetics.testId;
    if (state.synthetics?.resultId) headers['x-opsvorn-synthetics-result-id'] = state.synthetics.resultId;
    const body = buildBody(step, state, headers);
    const clientCert = step.clientCert?.cert
      ? {
          cert: strict(state, step.clientCert.cert, 'the client certificate'),
          key: strict(state, step.clientCert.key, 'the client key'),
          passphrase: step.clientCert.passphrase ? strict(state, step.clientCert.passphrase, 'the key passphrase') : undefined,
          ca: step.clientCert.ca ? strict(state, step.clientCert.ca, 'the CA certificate') : undefined,
        }
      : undefined;
    if (clientCert) {
      state.secrets.add(clientCert.key);
      if (clientCert.passphrase) state.secrets.add(clientCert.passphrase);
    }
    const remaining = remainingMs();
    if (remaining <= 0) throw new Error(timeoutText(state.timeoutMs));
    request = { method, url: mask(url), headers: maskHeaders(headers, mask), body: body ? mask(truncate(body, REQUEST_BODY_LIMIT)) : undefined };
    const res = await synthRequest({
      url,
      method,
      headers,
      body,
      timeoutMs: Math.min(step.timeoutMs ?? remaining, remaining),
      followRedirects: step.followRedirects,
      ignoreTls: step.ignoreTls,
      clientCert,
      digest,
      jar: state.jar,
      signal: state.signal,
    });
    request.headers = maskHeaders(res.sentHeaders, mask);
    const durationMs = round(performance.now() - started);
    const interp = (t: string) => interpolate(t, state.vars, state.fns);
    const assertions = evaluateApiAssertions(step.assertions?.length ? step.assertions : [DEFAULT_ASSERTION], res, durationMs, interp).map((a) => ({
      ...a,
      message: mask(a.message),
      actual: typeof a.actual === 'string' ? mask(truncate(a.actual, 500)) : a.actual,
    }));
    const extracted: Record<string, string> = {};
    const missing: string[] = [];
    for (const ex of step.extract ?? []) {
      const value = extractOne(ex, res, state.jar, durationMs);
      if (value === undefined) {
        missing.push(ex.name);
        continue;
      }
      state.vars[ex.name] = value;
      if (ex.secure) state.secrets.add(value);
      extracted[ex.name] = ex.secure ? MASK : mask(truncate(value, 500));
    }
    Object.assign(state.extracted, extracted);
    const bad = assertions.find((a) => !a.passed);
    const error = bad ? `Assertion failed: ${bad.message}` : missing.length ? `Could not extract ${missing.join(', ')} from the response` : undefined;
    state.spans.push(span(res.statusCode, error));
    return {
      name: step.name,
      kind: 'request',
      status: error ? 'failed' : 'passed',
      durationMs,
      statusCode: res.statusCode,
      url: mask(res.finalUrl),
      assertions,
      timings: res.timings,
      error,
      request,
      response: {
        statusCode: res.statusCode,
        headers: maskHeaders(res.headers, mask),
        body: res.body ? mask(truncate(res.body, error ? FAILED_RESPONSE_BODY_LIMIT : RESPONSE_BODY_LIMIT)) : undefined,
        size: res.size,
      },
      ...(Object.keys(extracted).length ? { extracted } : {}),
      traceIds: [state.traceId],
    };
  } catch (err) {
    const error = mask((err as Error).message || 'Request failed');
    state.spans.push(span(undefined, error));
    return {
      name: step.name,
      kind: 'request',
      status: 'failed',
      durationMs: round(performance.now() - started),
      url: mask(url),
      error,
      ...(request ? { request } : {}),
      traceIds: [state.traceId],
    };
  }
}

// The probes live in ./index, which imports this module: load them when the first network step runs.
let probes: Promise<typeof import('./index')> | undefined;
const loadProbes = () => (probes ??= import('./index'));

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new Error('Cancelled'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('Cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function maskDeep(value: unknown, mask: (t: string) => string): unknown {
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, mask));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v, mask)]));
  return value;
}

/** An assertion on `$.status` decides on its own, so a step can check that a port is closed. */
const assertsStatus = (list: ApiAssertion[] | undefined) => (list ?? []).some((a) => a.source === 'json' && /^(\$\.?)?status$/.test((a.property ?? '').trim()));

/** Runs one network step once: the probe, then assertions and extraction on its result document. */
async function attemptProtocol(step: ApiStep, state: ApiRunState): Promise<SyntheticStepResult> {
  const mask = maskWith(state);
  const started = performance.now();
  const spanId = newTraceparent(state.traceId).spanId;
  const type = step.protocol ?? 'tcp';
  let target = protocolTarget(type, step.check);
  const finish = (result: Omit<SyntheticStepResult, 'name' | 'kind' | 'durationMs' | 'url'>, probe?: Omit<NonNullable<SyntheticStepResult['protocol']>, 'type' | 'target'>): SyntheticStepResult => {
    state.spans.push({
      spanId,
      name: step.name,
      method: type.toUpperCase(),
      url: mask(target),
      error: result.error,
      startUs: state.startUs + Math.round((started - state.t0) * 1000),
      durationUs: Math.round((performance.now() - started) * 1000),
    });
    return { name: step.name, kind: 'protocol', durationMs: round(performance.now() - started), url: mask(target), ...result, protocol: { type, target: mask(target), ...probe } };
  };
  try {
    const values: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(step.check ?? {})) values[k] = typeof v === 'string' ? strict(state, v, `the ${k} option`) : v;
    target = protocolTarget(type, values);
    const { runCheck, validateConfig } = await loadProbes();
    const valid = validateConfig(type, coerceProtocolCheck(type, values));
    if (!valid.ok) throw new Error(`Invalid ${PROTOCOL_LABELS[type]} options: ${valid.error}`);
    const remaining = Math.round(state.deadline - performance.now());
    if (remaining <= 0) throw new Error(timeoutText(state.timeoutMs));
    const outcome = await abortable(runCheck(type, valid.config, { timeoutMs: Math.min(step.timeoutMs ?? remaining, remaining) }), state.signal);
    const up = outcome.status === 'up';
    const doc = { status: outcome.status, message: outcome.message, latencyMs: outcome.latencyMs, ...(outcome.details ?? {}) };
    const body = JSON.stringify(doc);
    const interp = (t: string) => interpolate(t, state.vars, state.fns);
    const res = { statusCode: 0, headers: {}, body, size: Buffer.byteLength(body), timings: { total: outcome.latencyMs } };
    const assertions = evaluateApiAssertions(step.assertions ?? [], res, outcome.latencyMs, interp).map((a) => ({
      ...a,
      message: mask(a.message),
      actual: typeof a.actual === 'string' ? mask(truncate(a.actual, 500)) : a.actual,
    }));
    const found = extractValues(step.extract, { ...res, latencyMs: outcome.latencyMs });
    const extracted: Record<string, string> = {};
    const missing: string[] = [];
    for (const ex of step.extract ?? []) {
      const value = found[ex.name];
      if (value === undefined) {
        missing.push(ex.name);
        continue;
      }
      state.vars[ex.name] = value;
      if (ex.secure) state.secrets.add(value);
      extracted[ex.name] = ex.secure ? MASK : mask(truncate(value, 500));
    }
    Object.assign(state.extracted, extracted);
    const bad = assertions.find((a) => !a.passed);
    const error =
      !up && !assertsStatus(step.assertions)
        ? mask(outcome.message || `${PROTOCOL_LABELS[type]} check failed`)
        : bad
          ? `Assertion failed: ${bad.message}`
          : missing.length
            ? `Could not extract ${missing.join(', ')} from the ${PROTOCOL_LABELS[type]} result`
            : undefined;
    return finish(
      { status: error ? 'failed' : 'passed', assertions, error, ...(Object.keys(extracted).length ? { extracted } : {}) },
      { up, message: mask(outcome.message), result: maskDeep(doc, mask) as Record<string, unknown> },
    );
  } catch (err) {
    return finish({ status: 'failed', error: mask((err as Error).message || `${PROTOCOL_LABELS[type]} check failed`) });
  }
}

async function withRetries(step: ApiStep, state: ApiRunState, attemptOnce: (step: ApiStep, state: ApiRunState) => Promise<SyntheticStepResult>): Promise<SyntheticStepResult> {
  const attempts = 1 + Math.min(Math.max(step.retry?.count ?? 0, 0), 5);
  let result: SyntheticStepResult | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    result = await attemptOnce(step, state);
    result.attempts = attempt;
    if (result.status === 'passed' || state.signal?.aborted) break;
    if (attempt < attempts) {
      const wait = Math.min(step.retry?.intervalMs ?? 0, state.deadline - performance.now());
      if (wait < 0) break;
      await sleep(wait, state.signal);
    }
  }
  return result!;
}

/** Runs a request step with its retries. */
export const runRequestStep = (step: ApiStep, state: ApiRunState) => withRetries(step, state, attemptRequest);

/** Runs a multistep API test. Never throws. */
export async function runApiTest(config: ApiConfig, opts: ApiRunOptions): Promise<ApiRunResult> {
  const state = createApiState({ ...opts, testVariables: config.variables });
  const results: SyntheticStepResult[] = [];
  let failed: SyntheticStepResult | undefined;
  let stop = false;
  let requestMs = 0;

  const push = (result: SyntheticStepResult) => {
    results.push(result);
    opts.onStep?.(results.length - 1, result);
  };

  const visit = async (steps: ApiStep[], depth: number, subtest?: string): Promise<void> => {
    for (const step of steps) {
      const kind = step.kind ?? 'request';
      const base = { name: step.name, kind, ...(subtest ? { subtest } : {}) };
      if (stop) {
        push({ ...base, status: 'skipped', durationMs: 0 });
        continue;
      }
      let result: SyntheticStepResult;
      if (state.signal?.aborted) result = { ...base, status: 'failed', durationMs: 0, error: 'Cancelled' };
      else if (performance.now() >= state.deadline) result = { ...base, status: 'failed', durationMs: 0, error: timeoutText(state.timeoutMs) };
      else if (kind === 'wait') {
        const started = performance.now();
        const want = Math.max(step.waitMs ?? 0, 0);
        await sleep(Math.min(want, state.deadline - started), state.signal);
        const waited = round(performance.now() - started);
        result =
          waited + 5 < want
            ? { ...base, status: 'failed', durationMs: waited, error: state.signal?.aborted ? 'Cancelled' : timeoutText(state.timeoutMs) }
            : { ...base, status: 'passed', durationMs: waited };
      } else if (kind === 'subtest') {
        const sub = step.testId ? state.env.tests[step.testId] : undefined;
        if (!sub || sub.type !== 'api') result = { ...base, status: 'failed', durationMs: 0, error: `Subtest ${step.testId ?? ''} was not found (it must be an API test)` };
        else if (depth >= MAX_SUBTEST_DEPTH) result = { ...base, status: 'failed', durationMs: 0, error: `Subtests can nest at most ${MAX_SUBTEST_DEPTH} levels` };
        else {
          const subConfig = sub.config as unknown as ApiConfig;
          for (const [k, v] of Object.entries(subConfig.variables ?? {})) if (!(k in state.vars)) state.vars[k] = interpolate(String(v), state.vars, state.fns);
          await visit(subConfig.steps ?? [], depth + 1, sub.name);
          continue;
        }
      } else {
        result = { ...(await withRetries(step, state, kind === 'protocol' ? attemptProtocol : attemptRequest)), ...(subtest ? { subtest } : {}) };
        requestMs += result.durationMs;
      }
      if (result.status === 'failed') {
        if (step.critical === false) result.allowedFailure = true;
        else {
          failed ??= result;
          if (!step.continueOnFailure) stop = true;
        }
      }
      push(result);
    }
  };

  await visit(config.steps ?? [], 0);

  const passed = results.filter((s) => s.status === 'passed').length;
  const allowed = results.filter((s) => s.allowedFailure).length;
  const lastStatus = [...results].reverse().find((s) => s.statusCode !== undefined)?.statusCode;
  const mask = maskWith(state);
  const outcome: ApiRunResult['outcome'] = {
    status: failed ? 'down' : 'up',
    latencyMs: requestMs,
    message: failed
      ? mask(`Step "${failed.name}" failed: ${failed.error}`)
      : `${passed} step(s) passed in ${requestMs}ms${allowed ? ` (${allowed} non-critical step${allowed === 1 ? '' : 's'} failed)` : ''}`,
    traceId: state.traceId,
    details: {
      steps: results,
      statusCode: lastStatus,
      trace: {
        spanId: newTraceparent(state.traceId).spanId,
        startUs: state.startUs,
        durationUs: Math.round((performance.now() - state.t0) * 1000),
        error: failed?.error,
        steps: state.spans,
      },
      ...(Object.keys(state.extracted).length ? { variables: state.extracted } : {}),
      ...(opts.synthetics ? { synthetics: { ...opts.synthetics } } : {}),
    },
  };
  return { outcome, state };
}

/** Scheduled and preview runs: global variables come from the registered provider (or the server, on runners). */
export async function apiCheck(config: ApiConfig, ctx: { timeoutMs: number; monitorId?: string; locationId?: string }): Promise<CheckOutcome> {
  const env = await resolveEnv(config);
  return (await runApiTest(config, { timeoutMs: ctx.timeoutMs, env, synthetics: scheduledIds(ctx) })).outcome;
}

export { statusMatches };
