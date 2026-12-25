// Synthetics demo data: an API test and a two-device browser test of the Acme shop, global variables
// (a secret, a TOTP seed and a token that a test refreshes), two suites, a week of scheduled results
// and three days of CI batches in which a pull request breaks checkout and is fixed.
//
// With Chromium installed, the demo also runs the smoke suite at startup, accepts its screenshots
// as visual baselines, and runs the checkout suite against a "preview deploy" of the shop whose
// product cards changed colour: the visual check fails with a highlighted diff (/synthetics/ci).
//
// At startup it also gives the shop's RUM application (the RUM demo's, else a new one with a week of
// visitors) the sessions that runs of the browser test left behind, for /synthetics/coverage.
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { checkResults, monitorDailyStats, monitorEvents, monitorLocationState, monitors, syntheticBatches, syntheticRuns } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import { DEVICES as DEVICE_PROFILES, RESULT_ARTIFACT } from '../src/shared/types';
import type { CiMetadata, DeviceId, DeviceRunResult, NetworkEntry, PageVitals, SyntheticDetails, SyntheticStepResult, TestOverrides } from '../src/shared/types';
import { rumAppByToken } from '../src/telemetry/rum/apps';
import { ingestRumBatch } from '../src/telemetry/rum/ingest';
import { rumBatchSchema } from '../src/telemetry/rum/wire';
import type { DemoKit, DemoSeed } from './demo-kit';
import { SHOP, ShopTraffic } from './rum-demo/traffic';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MASK = '••••••••';
const DEVICES: DeviceId[] = ['desktop', 'iphone'];
const DEVICE_NAMES: Record<string, string> = { desktop: 'Desktop', iphone: 'iPhone' };
const REPO = 'acme/shop';
const PIPELINES = 'https://github.example.com/acme/shop/actions/runs';

type Rand = () => number;
type Json = Record<string, unknown>;
type LogLine = { at: number; level: string; message: string };
type Outcome = { details: SyntheticDetails; durationMs: number; message: string; status: 'up' | 'down' };
interface TestRef {
  id: string;
  name: string;
  type: 'api' | 'browser';
  /** The base demo's "Checkout flow (multi-step API)". */
  legacy?: boolean;
}

/** mulberry32: the same history on every start. */
function prng(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const between = (rand: Rand, min: number, max: number) => Math.round(min + rand() * (max - min));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the tests

const ORDER_SCHEMA = JSON.stringify({
  type: 'object',
  required: ['status', 'orderId'],
  properties: { status: { enum: ['confirmed', 'pending'] }, orderId: { type: 'string', pattern: '^ord_' } },
});

const API_STEPS = [
  {
    name: 'Log in',
    method: 'POST',
    url: '{{ SHOP_URL }}/api/login',
    headers: { 'x-otp': "{{ totp('SHOP_2FA') }}" },
    bodyType: 'json',
    body: '{"email":"{{ SHOP_USER }}","password":"{{ SHOP_PASSWORD }}"}',
    assertions: [
      { source: 'status', operator: 'eq', target: 200 },
      { source: 'json', property: '$.token', operator: 'matches', target: '^demo-' },
    ],
    extract: [{ name: 'TOKEN', source: 'json', path: '$.token', secure: true }],
  },
  {
    name: 'Search the catalog',
    method: 'GET',
    url: '{{ SHOP_URL }}/api/search?q=rain+shell',
    bodyType: 'none',
    assertions: [
      { source: 'status', operator: 'eq', target: 200 },
      { source: 'json', property: '$.results', operator: 'gt', target: 0 },
      { source: 'timing', property: 'ttfb', operator: 'lt', target: 1500 },
    ],
  },
  {
    name: 'Add to cart',
    method: 'POST',
    url: '{{ SHOP_URL }}/api/cart',
    auth: { type: 'bearer', token: '{{ TOKEN }}' },
    bodyType: 'json',
    body: '{"sku":"RAIN-SHELL-M","quantity":1}',
    assertions: [
      { source: 'status', operator: 'eq', target: 201 },
      { source: 'json', property: '$.items', operator: 'eq', target: 1 },
    ],
    extract: [{ name: 'CART_ID', source: 'json', path: '$.cartId' }],
  },
  {
    name: 'Pay',
    method: 'POST',
    url: '{{ SHOP_URL }}/api/checkout',
    auth: { type: 'bearer', token: '{{ TOKEN }}' },
    bodyType: 'json',
    body: '{"cartId":"{{ CART_ID }}","payment":"saved_card"}',
    assertions: [
      { source: 'status', operator: 'eq', target: 200 },
      { source: 'json', property: '$.status', operator: 'eq', target: 'confirmed' },
      { source: 'json_schema', operator: 'eq', target: ORDER_SCHEMA },
      { source: 'latency', operator: 'lt', target: 2000 },
    ],
    extract: [{ name: 'ORDER_ID', source: 'json', path: '$.orderId' }],
  },
];

/** A network step before the flow: the shop must accept connections at all. */
const SHOP_PORT_STEP = {
  kind: 'protocol',
  name: 'Shop accepts connections',
  protocol: 'tcp',
  check: { host: '{{ SHOP_HOST }}', port: '{{ SHOP_PORT }}' },
  assertions: [{ source: 'latency', operator: 'lt', target: 500 }],
};

const apiRequest = (name: string, method: string, path: string, extra: Json = {}) => ({
  name,
  method,
  url: `{{ SHOP_URL }}${path}`,
  bodyType: 'none',
  ...extra,
});

const BROWSER_STEPS = [
  { action: 'goto', value: '{{ SHOP_URL }}/', name: 'Open the storefront' },
  { action: 'assert_text', locator: { role: 'heading', name: 'Acme Shop' }, value: 'Acme Shop', name: 'Storefront renders' },
  { action: 'assert_visible', locator: { text: 'Trail runners' }, name: 'Products are listed' },
  { action: 'assert_visual', locator: { css: '.grid' }, threshold: 0.01, name: 'Product grid looks right' },
  {
    action: 'http',
    name: 'Search answers',
    request: apiRequest('Search', 'GET', '/api/search?q=daypack', {
      assertions: [
        { source: 'status', operator: 'eq', target: 200 },
        { source: 'json', property: '$.results', operator: 'gt', target: 0 },
      ],
    }),
  },
  { action: 'click', locator: { role: 'link', name: 'Sign in' }, name: 'Open sign-in' },
  { action: 'fill', locator: { placeholder: 'Email' }, value: '{{ SHOP_USER }}', name: 'Enter email' },
  { action: 'fill', locator: { placeholder: 'Password' }, value: '{{ SHOP_PASSWORD }}', name: 'Enter password' },
  { action: 'click', locator: { role: 'button', name: 'Sign in' }, name: 'Submit' },
  { action: 'assert_text', locator: { role: 'heading', name: 'Welcome back' }, value: 'Welcome back', name: 'Signed in' },
  {
    action: 'http',
    name: 'Add to cart',
    request: apiRequest('Add to cart', 'POST', '/api/cart', {
      auth: { type: 'bearer', token: '{{ SHOP_API_TOKEN }}' },
      bodyType: 'json',
      body: '{"sku":"DAYPACK-20L","quantity":1}',
      assertions: [{ source: 'status', operator: 'eq', target: 201 }],
      extract: [{ name: 'CART_ID', source: 'json', path: '$.cartId' }],
    }),
  },
  {
    action: 'http',
    name: 'Pay',
    request: apiRequest('Pay', 'POST', '/api/checkout', {
      auth: { type: 'bearer', token: '{{ SHOP_API_TOKEN }}' },
      bodyType: 'json',
      body: '{"cartId":"{{ CART_ID }}"}',
      assertions: [
        { source: 'status', operator: 'eq', target: 200 },
        { source: 'json', property: '$.status', operator: 'eq', target: 'confirmed' },
      ],
    }),
  },
  { action: 'assert_no_console_errors', name: 'No console errors' },
];

// ------------------------------------------------------------------ fabricated results

type AssertionDef = { source: string; property?: string; operator: string; target?: string | number };
const OPS: Record<string, string> = { eq: '=', lt: '<', gt: '>', matches: 'matches' };

/** The engine's wording for an assertion (checks/assertions.ts and checks/api.ts). */
function describe(a: AssertionDef, passed: boolean, actual: unknown): string {
  if (a.source === 'json_schema') return passed ? 'body matches the JSON schema' : `body does not match the JSON schema: ${String(actual)}`;
  const subject = a.source === 'timing' ? `${a.property} time` : a.source === 'json' ? `json ${a.property}` : a.source;
  const target = a.source === 'timing' ? String(a.target) : JSON.stringify(a.target);
  return `${subject} ${OPS[a.operator] ?? a.operator} ${target}${passed ? '' : ` (actual: ${actual === undefined ? 'missing' : String(actual)})`}`;
}

/** What one API test run looked like: a TCP check and four requests; the payment may be declined or hit a 502. */
function apiSteps(base: string, rand: Rand, opts: { declined?: boolean; full?: boolean; payStatus?: number } = {}): SyntheticStepResult[] {
  const token = `demo-${Math.floor(rand() * 36 ** 8).toString(36)}`;
  const order = `ord_${between(rand, 100_000, 999_999)}`;
  const payStatus = opts.payStatus ?? 200;
  const pay =
    payStatus !== 200
      ? { error: 'Bad gateway', upstream: 'payments' }
      : opts.declined
        ? { status: 'declined', reason: 'express_checkout_requires_billing_address', orderId: null }
        : { status: 'confirmed', orderId: order };
  const schemaErrors = '$.status must be one of ["confirmed","pending"]; $.orderId expected string, got null';
  const plan: Array<{ path: string; status: number; ttfb: number; body: Json; actuals: unknown[]; extracted?: Record<string, string> }> = [
    { path: '/api/login', status: 200, ttfb: between(rand, 42, 85), body: { token }, actuals: [200, token], extracted: { TOKEN: MASK } },
    { path: '/api/search?q=rain+shell', status: 200, ttfb: between(rand, 465, 640), body: { query: 'rain shell', results: 24 }, actuals: [200, 24, null] },
    { path: '/api/cart', status: 201, ttfb: between(rand, 32, 75), body: { cartId: 'cart_7f3a', items: 1 }, actuals: [201, 1], extracted: { CART_ID: 'cart_7f3a' } },
    {
      path: '/api/checkout',
      status: payStatus,
      ttfb: between(rand, 85, 170),
      body: pay,
      actuals: [payStatus, payStatus === 200 ? pay.status : undefined, opts.declined ? schemaErrors : null, null],
      ...(payStatus === 200 && !opts.declined ? { extracted: { ORDER_ID: order } } : {}),
    },
  ];
  const shop = new URL(base);
  const target = `tcp://${shop.hostname}:${shop.port || 80}`;
  const connect = between(rand, 1, 3);
  const latency = SHOP_PORT_STEP.assertions[0]!;
  const preflight: SyntheticStepResult = {
    name: SHOP_PORT_STEP.name,
    kind: 'protocol',
    status: 'passed',
    durationMs: connect + 1,
    url: target,
    ...(opts.full ? { assertions: [{ assertion: latency, passed: true, actual: connect, message: describe(latency, true, connect) }] as SyntheticStepResult['assertions'] } : {}),
    protocol: { type: 'tcp', target, up: true, message: `Connected in ${connect}ms`, ...(opts.full ? { result: { status: 'up', message: `Connected in ${connect}ms`, latencyMs: connect } } : {}) },
  };
  return [preflight, ...plan.map((p, i): SyntheticStepResult => {
    const def = API_STEPS[i]!;
    const download = between(rand, 1, 4);
    const timings = { dns: 0, connect: between(rand, 0, 2), ttfb: p.ttfb, download, total: p.ttfb + download + 1 };
    const assertions = (def.assertions as AssertionDef[]).map((a, j) => {
      const actual = a.source === 'timing' ? p.ttfb : a.source === 'latency' ? timings.total : p.actuals[j];
      const passed =
        a.source === 'json_schema'
          ? actual === null
          : a.operator === 'eq'
            ? actual === a.target
            : a.operator === 'lt'
              ? Number(actual) < Number(a.target)
              : a.operator === 'gt'
                ? Number(actual) > Number(a.target)
                : new RegExp(String(a.target)).test(String(actual));
      return { assertion: a, passed, actual: a.source === 'json_schema' ? undefined : actual, message: describe(a, passed, actual) };
    }) as SyntheticStepResult['assertions'] & object;
    const bad = assertions.find((a) => !a.passed);
    const text = JSON.stringify(p.body);
    const url = `${base}${p.path}`;
    const headers: Record<string, string> = { 'user-agent': 'Opsvorn-Synthetics/0.1 (+https://opsvorn.com)', accept: '*/*' };
    if (def.method !== 'GET') headers['content-type'] = 'application/json';
    if (i > 1) headers.authorization = `Bearer ${MASK}`;
    if (i === 0) headers['x-otp'] = String(between(rand, 100_000, 999_999));
    return {
      name: def.name,
      kind: 'request',
      status: bad ? 'failed' : 'passed',
      durationMs: timings.total,
      statusCode: p.status,
      url,
      timings,
      ...(bad ? { error: `Assertion failed: ${bad.message}` } : {}),
      ...(opts.full
        ? {
            assertions,
            request: { method: def.method, url, headers, ...(def.body ? { body: def.body.replace('{{ SHOP_USER }}', 'synthetic@example.com').replace('{{ SHOP_PASSWORD }}', MASK).replace('{{ CART_ID }}', 'cart_7f3a') } : {}) },
            response: { statusCode: p.status, headers: { 'content-type': 'application/json', 'content-length': String(text.length) }, body: i === 0 ? JSON.stringify({ token: MASK }) : text, size: text.length },
          }
        : {}),
      ...(p.extracted ? { extracted: p.extracted } : {}),
    };
  })];
}

const BROWSER_STEP_TIMES: Array<[number, number]> = [
  [380, 900], [40, 140], [20, 90], [120, 260], [470, 650], [260, 520], [60, 140], [50, 120], [280, 560], [30, 120], [35, 90], [90, 180], [5, 20],
];

/** One device's pass through the storefront test; `failAt` fails that step (and skips the rest). */
function browserSteps(base: string, rand: Rand, device: DeviceId, failAt?: { step: number; error: string }, full = false): SyntheticStepResult[] {
  const slow = device === 'iphone' ? 1.25 : 1;
  return BROWSER_STEPS.map((s, i): SyntheticStepResult => {
    const [min, max] = BROWSER_STEP_TIMES[i]!;
    const skipped = failAt !== undefined && i > failAt.step;
    const failed = failAt?.step === i;
    const durationMs = skipped ? 0 : failed ? 10_000 + between(rand, 5, 40) : Math.round(between(rand, min, max) * slow);
    const locator = 'locator' in s && s.locator ? { strategy: Object.keys(s.locator)[0] as 'role', value: s.locator.name ? `${s.locator.role} "${s.locator.name}"` : Object.values(s.locator)[0]!, fragile: false, tried: [Object.keys(s.locator)[0] as 'role'] } : undefined;
    return {
      name: s.name,
      kind: s.action,
      status: skipped ? 'skipped' : failed ? 'failed' : 'passed',
      durationMs,
      ...(failed ? { error: failAt.error } : {}),
      ...(s.action === 'goto' ? { url: `${base}/` } : {}),
      ...(s.action === 'http' ? { statusCode: s.name === 'Add to cart' ? 201 : 200, url: `${base}${s.name === 'Search answers' ? '/api/search?q=daypack' : s.name === 'Add to cart' ? '/api/cart' : '/api/checkout'}` } : {}),
      ...(full && locator && !skipped ? { locator } : {}),
      ...(s.name === 'Add to cart' && !skipped ? { extracted: { CART_ID: 'cart_7f3a' } } : {}),
      ...(full ? { device } : {}),
    };
  });
}

function pages(base: string, rand: Rand, device: DeviceId, upTo = 99): PageVitals[] {
  const slow = device === 'iphone' ? 1.3 : 1;
  const page = (url: string, step: number, ttfb: number): PageVitals => {
    const fcp = Math.round((ttfb + between(rand, 60, 140)) * slow);
    return { url, step, ttfb, fcp, lcp: fcp + between(rand, 10, 90), cls: Math.round(rand() * 20) / 1000, domContentLoaded: fcp - between(rand, 5, 30), load: fcp + between(rand, 20, 70) };
  };
  return [page(`${base}/`, 0, between(rand, 70, 150)), page(`${base}/login`, 5, between(rand, 8, 30)), page(`${base}/login`, 8, between(rand, 10, 35))].filter((p) => (p.step ?? 0) <= upTo);
}

function network(base: string, rand: Rand, device: DeviceId, upTo = 99): NetworkEntry[] {
  const entries: NetworkEntry[] = [];
  let at = 0;
  const add = (method: string, path: string, status: number, step: number, wait: number) => {
    if (step > upTo) return;
    at += between(rand, 20, 400);
    const receive = between(rand, 1, 6);
    entries.push({ url: `${base}${path}`, method, status, resourceType: 'document', startMs: at, durationMs: wait + receive + 2, timing: { blocked: 1, dns: 0, connect: 1, send: 0, wait, receive }, size: between(rand, 900, 1400), step, device });
    at += wait + receive;
  };
  add('GET', '/', 200, 0, between(rand, 70, 150));
  add('GET', '/login', 200, 5, between(rand, 6, 25));
  add('POST', '/login', 200, 8, between(rand, 8, 30));
  return entries;
}

function browserDetails(base: string, rand: Rand, devices: DeviceId[], failure?: { device: DeviceId; step: number; error: string }, full = false): Outcome {
  const runs = devices.map((device) => {
    const fail = failure?.device === device ? failure : undefined;
    const steps = browserSteps(base, rand, device, fail, full);
    const durationMs = steps.reduce((n, s) => n + s.durationMs, 0) + between(rand, 600, 1400);
    return { device, steps, durationMs, fail, pages: pages(base, rand, device, fail?.step), network: network(base, rand, device, fail?.step) };
  });
  const multi = devices.length > 1;
  const failed = runs.find((r) => r.fail);
  const reported = failed ?? runs[0]!;
  const durationMs = runs.reduce((n, r) => n + r.durationMs, 0);
  const passed = reported.steps.filter((s) => s.status === 'passed').length;
  const message = failed
    ? `${multi ? `[${DEVICE_NAMES[failed.device]}] ` : ''}Step "${BROWSER_STEPS[failed.fail!.step]!.name}" failed: ${failed.fail!.error}`
    : `${passed} step(s) passed in ${durationMs}ms${multi ? ` on ${devices.length} devices` : ''}`;
  const last = reported.pages.at(-1);
  const details: SyntheticDetails = {
    steps: reported.steps,
    pages: reported.pages,
    network: full ? runs.flatMap((r) => r.network) : [],
    ...(last ? { vitals: { ttfb: last.ttfb, fcp: last.fcp, lcp: last.lcp, cls: last.cls, domContentLoaded: last.domContentLoaded, load: last.load } } : {}),
    url: failed ? `${base}/login` : `${base}/login`,
    fragileSteps: 0,
    variables: failed && failed.fail!.step < 10 ? {} : { CART_ID: 'cart_7f3a' },
    ...(multi
      ? {
          devices: runs.map(
            (r): DeviceRunResult => ({
              device: r.device,
              status: r.fail ? 'down' : 'up',
              message: r.fail ? `Step "${BROWSER_STEPS[r.fail.step]!.name}" failed: ${r.fail.error}` : `${r.steps.filter((s) => s.status === 'passed').length} step(s) passed`,
              durationMs: r.durationMs,
              steps: r.steps,
              pages: r.pages,
            }),
          ),
        }
      : {}),
  };
  return { details, durationMs, message, status: failed ? 'down' : 'up' };
}

function apiDetails(base: string, rand: Rand, opts: { declined?: boolean; full?: boolean; payStatus?: number } = {}): Outcome {
  const steps = apiSteps(base, rand, opts);
  const durationMs = steps.reduce((n, s) => n + s.durationMs, 0) + between(rand, 4, 20);
  const failed = steps.find((s) => s.status === 'failed');
  return {
    details: { steps, variables: { TOKEN: MASK, CART_ID: 'cart_7f3a', ...(failed ? {} : { ORDER_ID: steps.at(-1)!.extracted?.ORDER_ID ?? '' }) } },
    durationMs,
    message: failed ? `Step "${failed.name}" failed: ${failed.error}` : `${steps.length} step(s) passed in ${durationMs}ms`,
    status: failed ? 'down' : 'up',
  };
}

/** The base demo's older three-step checkout check ("Checkout flow (multi-step API)"). */
function legacyDetails(base: string, rand: Rand, declined: boolean): Outcome {
  const step = (name: string, path: string, statusCode: number, ttfb: number, error?: string): SyntheticStepResult => {
    const download = between(rand, 1, 3);
    const total = ttfb + download + 1;
    return { name, kind: 'request', status: error ? 'failed' : 'passed', durationMs: total, statusCode, url: `${base}${path}`, timings: { dns: 0, connect: 1, ttfb, download, total }, ...(error ? { error } : {}) };
  };
  const steps = [
    step('Log in', '/api/login', 200, between(rand, 42, 85)),
    step('Add to cart', '/api/cart', 201, between(rand, 32, 75)),
    step('Check out', '/api/checkout', 200, between(rand, 85, 170), declined ? 'Assertion failed: json $.status = "confirmed" (actual: declined)' : undefined),
  ];
  const durationMs = steps.reduce((n, s) => n + s.durationMs, 0) + between(rand, 4, 20);
  return {
    details: { steps },
    durationMs,
    message: declined ? `Step "Check out" failed: ${steps[2]!.error}` : `3 step(s) passed in ${durationMs}ms`,
    status: declined ? 'down' : 'up',
  };
}

// ------------------------------------------------------------------ scheduled history

async function backfill(kit: DemoKit, tests: { api: TestRef; browser: TestRef }, now: number): Promise<number> {
  const { ctx } = kit;
  const base = kit.shopUrl;
  const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
  const results: Array<typeof checkResults.$inferInsert> = [];
  const daily = new Map<string, typeof monitorDailyStats.$inferInsert>();
  const events: Array<typeof monitorEvents.$inferInsert> = [];
  const count = (monitorId: string, at: number, up: boolean, latency: number) => {
    const key = `${monitorId}|${dayKey(at)}`;
    const d = daily.get(key) ?? { monitorId, day: dayKey(at), total: 0, up: 0, down: 0, latencySum: 0, latencyMax: 0 };
    d.total! += 1;
    if (up) d.up! += 1;
    else d.down! += 1;
    d.latencySum! += latency;
    d.latencyMax = Math.max(d.latencyMax ?? 0, latency);
    daily.set(key, d);
  };
  const push = (test: TestRef, at: number, r: Outcome) => {
    results.push({ monitorId: test.id, locationId: 'local', status: r.status, latencyMs: r.durationMs, message: r.message, details: r.details, createdAt: new Date(at) });
    count(test.id, at, r.status === 'up', r.durationMs);
  };

  // Raw results: every 5 minutes for the last day, every 15 minutes for the six days before.
  const times: number[] = [];
  for (let t = now - 7 * DAY + 15 * MINUTE; t < now - DAY; t += 15 * MINUTE) times.push(t);
  for (let t = now - DAY + 5 * MINUTE; t < now - 2 * MINUTE; t += 5 * MINUTE) times.push(t);

  const apiRand = prng(4201);
  // The payments gateway answered 502 for three runs in a row, three days ago: a page, then recovery.
  const outageStart = now - 3 * DAY - 7 * HOUR;
  const outageEnd = outageStart + 45 * MINUTE;
  let wasDown = false;
  for (const t of times) {
    const down = t >= outageStart && t < outageEnd;
    const r = apiDetails(base, apiRand, down ? { payStatus: 502 } : {});
    push(tests.api, t, r);
    if (down && !wasDown) events.push({ monitorId: tests.api.id, fromStatus: 'up', toStatus: 'down', message: r.message, createdAt: new Date(t + 15 * MINUTE) });
    if (!down && wasDown) events.push({ monitorId: tests.api.id, fromStatus: 'down', toStatus: 'up', message: r.message, createdAt: new Date(t) });
    wasDown = down;
  }

  const browserRand = prng(4202);
  // Two one-off failures (no alert: the test needs two failures in a row): the flakiness score.
  const flaky = [
    { at: now - 6 * HOUR - 12 * MINUTE, device: 'iphone' as DeviceId, step: 9, error: 'No element matched role heading "Welcome back" within 10000ms' },
    { at: now - 2 * DAY - 9 * HOUR, device: 'desktop' as DeviceId, step: 4, error: 'Assertion failed: status = 200 (actual: 504)' },
  ];
  const nearest = (at: number) => times.reduce((best, t) => (Math.abs(t - at) < Math.abs(best - at) ? t : best), times[0]!);
  const flakyAt = new Map(flaky.map((f) => [nearest(f.at), f]));
  for (const t of times) {
    const f = flakyAt.get(t);
    push(tests.browser, t, browserDetails(base, browserRand, DEVICES, f ? { device: f.device, step: f.step, error: f.error } : undefined));
  }

  // Daily rollups for the three weeks before the raw results (the 30-day uptime bars).
  const startOfToday = now - (now % DAY);
  const rollupRand = prng(4203);
  for (let d = 29; d >= 8; d--) {
    const day = startOfToday - d * DAY;
    for (const [test, latency, perDay] of [
      [tests.api, 880, 288],
      [tests.browser, 8_400, 288],
    ] as const) {
      const down = rollupRand() < 0.15 ? 1 : 0;
      const avg = latency * (0.92 + rollupRand() * 0.16);
      daily.set(`${test.id}|${dayKey(day)}`, { monitorId: test.id, day: dayKey(day), total: perDay, up: perDay - down, down, latencySum: Math.round(avg * perDay), latencyMax: Math.round(avg * 1.9) });
    }
  }
  for (const test of [tests.api, tests.browser]) {
    events.push({ monitorId: test.id, fromStatus: 'pending', toStatus: 'up', message: 'First run passed', createdAt: new Date(now - 30 * DAY) });
  }

  for (let i = 0; i < results.length; i += 500) await ctx.db.insert(checkResults).values(results.slice(i, i + 500));
  const rows = [...daily.values()];
  for (let i = 0; i < rows.length; i += 500) {
    await ctx.db
      .insert(monitorDailyStats)
      .values(rows.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [monitorDailyStats.monitorId, monitorDailyStats.day],
        set: {
          total: sql`${monitorDailyStats.total} + excluded.total`,
          up: sql`${monitorDailyStats.up} + excluded.up`,
          down: sql`${monitorDailyStats.down} + excluded.down`,
          latencySum: sql`${monitorDailyStats.latencySum} + excluded.latency_sum`,
          latencyMax: sql`greatest(${monitorDailyStats.latencyMax}, excluded.latency_max)`,
        },
      });
  }
  await ctx.db.insert(monitorEvents).values(events);

  // The latest result is each test's current state, as if the scheduler had been running all along.
  for (const test of [tests.api, tests.browser]) {
    const last = results.filter((r) => r.monitorId === test.id).at(-1)!;
    await ctx.db
      .insert(monitorLocationState)
      .values({ monitorId: test.id, locationId: 'local', status: 'up', consecutiveSuccesses: 12, lastResultAt: last.createdAt, lastLatencyMs: last.latencyMs, lastMessage: last.message })
      .onConflictDoNothing();
    await ctx.db
      .update(monitors)
      .set({ createdAt: new Date(now - 30 * DAY), status: 'up', statusChangedAt: new Date(test === tests.api ? outageEnd : now - 30 * DAY), lastCheckAt: last.createdAt as Date })
      .where(eq(monitors.id, test.id));
  }
  return results.length;
}

// ------------------------------------------------------------------ CI history

interface BatchSpec {
  at: number;
  source: 'ci' | 'manual';
  suite?: { id: string; name: string; retries: number };
  createdBy: string;
  metadata: CiMetadata;
  overrides?: TestOverrides;
  tests: Array<{ test: TestRef; blocking?: boolean; devices?: DeviceId[] }>;
  /** Pull request 482's first commit: the express-checkout change declines saved-card payments. */
  declined?: boolean;
  /** The desktop run failed its first attempt and passed on retry. */
  flakyDesktop?: boolean;
}

async function fabricateBatches(kit: DemoKit, specs: BatchSpec[]): Promise<number> {
  const rand = prng(4301);
  let runCount = 0;
  for (const spec of specs) {
    const base = spec.overrides?.startUrlSubstitution?.replacement ?? kit.shopUrl;
    const trigger = spec.source === 'ci' ? 'ci' : 'manual';
    const retries = spec.suite?.retries ?? 0;
    const runs: Array<typeof syntheticRuns.$inferInsert> = [];
    let lastEnd = spec.at;
    for (const { test, blocking = true, devices } of spec.tests) {
      for (const device of test.type === 'browser' ? (devices ?? DEVICES) : [null]) {
        const queued = spec.at + between(rand, 150, 900);
        const logs: LogLine[] = [];
        let at = queued + between(rand, 100, 400);
        const attemptOnce = (failing: boolean): Outcome => {
          const r = test.legacy
            ? legacyDetails(base, rand, failing)
            : test.type === 'api'
              ? apiDetails(base, rand, { declined: failing, full: true })
              : browserDetails(base, rand, [device!], failing ? { device: device!, step: 9, error: 'No element matched role heading "Welcome back" within 10000ms' } : undefined, true);
          logs.push({ at, level: 'info', message: `Running ${test.type === 'api' ? 'API' : 'browser'} test "${test.name}"${device ? ` on ${device}` : ''} (server)` });
          for (const s of r.details.steps ?? []) {
            at += s.durationMs;
            if (s.status !== 'skipped') logs.push({ at, level: s.status === 'failed' ? 'warn' : 'info', message: `${s.status === 'passed' ? '✓' : '✗'} ${s.name}${s.error ? `: ${s.error}` : ''}` });
          }
          return r;
        };
        // PR 482's first commit declines saved-card payments (both checkout API tests fail on every
        // attempt); the desktop browser run of that batch fails once and passes on its retry.
        const declined = test.type === 'api' && Boolean(spec.declined);
        let attempt = 1;
        let result = attemptOnce(declined || (test.type === 'browser' && Boolean(spec.flakyDesktop) && device === 'desktop'));
        while (result.status === 'down' && attempt <= retries) {
          logs.push({ at, level: 'warn', message: `Attempt ${attempt} failed: ${result.message}. Retrying in 2s` });
          at += 2000;
          attempt += 1;
          result = attemptOnce(declined);
        }
        const status = result.status === 'down' ? 'failed' : 'passed';
        const message = result.message;
        const finished = at + between(rand, 30, 120);
        lastEnd = Math.max(lastEnd, finished);
        runs.push({
          testId: test.id,
          testName: test.name,
          testType: test.type,
          locationId: 'local',
          device,
          trigger,
          status,
          blocking,
          attempt,
          maxAttempts: retries + 1,
          retryIntervalMs: retries ? 2000 : 0,
          flaky: status === 'passed' && attempt > 1,
          durationMs: finished - queued,
          message,
          details: result.details,
          logs,
          createdBy: spec.createdBy,
          createdAt: new Date(queued - 100),
          startedAt: new Date(queued),
          finishedAt: new Date(finished),
        });
      }
    }
    const failed = runs.some((r) => r.status === 'failed' && r.blocking);
    const [batch] = await kit.ctx.db
      .insert(syntheticBatches)
      .values({
        status: failed ? 'failed' : 'passed',
        source: spec.source,
        suiteId: spec.suite?.id ?? null,
        suiteName: spec.suite?.name ?? null,
        metadata: spec.metadata,
        overrides: spec.overrides ?? {},
        createdBy: spec.createdBy,
        createdAt: new Date(spec.at),
        finishedAt: new Date(lastEnd + between(rand, 200, 900)),
      })
      .returning({ id: syntheticBatches.id });
    await kit.ctx.db.insert(syntheticRuns).values(runs.map((r) => ({ ...r, batchId: batch!.id })));
    runCount += runs.length;
  }
  return runCount;
}

const sha = (seed: string) => crypto.createHash('sha1').update(seed).digest('hex');

/** What the page showed when a fabricated step failed: the sign-in form still on screen, the storefront behind a failed search request. */
const FAILURE_SHOT: Record<number, number> = { 9: 7, 4: 2 };

/**
 * The fabricated history has no pixels: lend it the startup run's real screenshots. Every step of
 * the CI runs gets one; the two flaky scheduled runs get their failure screenshot (scheduled runs
 * keep only that one).
 */
async function lendScreenshots(kit: DemoKit, testId: string, shots: Map<string, Array<string | undefined>>, before: Date): Promise<number> {
  const { db } = kit.ctx;
  const shotFor = (device: string, s: SyntheticStepResult, i: number) => (s.status === 'skipped' ? undefined : shots.get(device)?.[s.status === 'failed' ? (FAILURE_SHOT[i] ?? i) : i]);
  let lent = 0;
  const runs = await db
    .select({ id: syntheticRuns.id, device: syntheticRuns.device, details: syntheticRuns.details })
    .from(syntheticRuns)
    .where(and(eq(syntheticRuns.testId, testId), lt(syntheticRuns.createdAt, before)));
  for (const run of runs) {
    const details = run.details as SyntheticDetails | null;
    if (!details?.steps || !run.device) continue;
    const steps = details.steps.map((s, i) => {
      const shot = shotFor(run.device!, s, i);
      return shot ? { ...s, screenshot: shot } : s;
    });
    const failed = steps.find((s) => s.status === 'failed');
    await db
      .update(syntheticRuns)
      .set({ details: { ...details, steps }, ...(failed?.screenshot ? { artifact: failed.screenshot } : {}) })
      .where(eq(syntheticRuns.id, run.id));
    lent++;
  }
  const failures = await db
    .select({ id: checkResults.id, details: checkResults.details })
    .from(checkResults)
    .where(and(eq(checkResults.monitorId, testId), eq(checkResults.status, 'down'), lt(checkResults.createdAt, before)));
  for (const r of failures) {
    const details = r.details as SyntheticDetails | null;
    const device = details?.devices?.find((d) => d.status === 'down');
    const index = device?.steps.findIndex((s) => s.status === 'failed') ?? -1;
    const shot = device && index >= 0 ? shotFor(device.device, device.steps[index]!, index) : undefined;
    if (!details || !device || !shot) continue;
    const mark = (steps: SyntheticStepResult[]) => steps.map((s, i) => (i === index ? { ...s, screenshot: RESULT_ARTIFACT } : s));
    const next: SyntheticDetails = { ...details, steps: mark(details.steps ?? []), devices: details.devices!.map((d) => (d === device ? { ...d, steps: mark(d.steps) } : d)) };
    await db.update(checkResults).set({ artifact: shot, details: next }).where(eq(checkResults.id, r.id));
    lent++;
  }
  return lent;
}

// ------------------------------------------------------------------ RUM coverage (/synthetics/coverage)

interface RumAppReply {
  id: string;
  name: string;
  service: string;
  clientToken: string;
}

const HEADLESS_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36';

/** The shop's RUM application: the RUM demo's when it runs, else a new one with a week of visitors. */
async function shopRumApp(kit: DemoKit): Promise<{ app: RumAppReply; traffic: ShopTraffic | null }> {
  const find = async () => {
    const { apps } = await kit.api<{ apps: RumAppReply[] }>('GET', '/rum/apps');
    return apps.find((a) => a.service === 'shop-web') ?? apps.find((a) => a.name.toLowerCase() === 'acme shop');
  };
  const existing = await find();
  if (existing) return { app: existing, traffic: null };
  try {
    const app = await kit.api<RumAppReply>('POST', '/rum/apps', { name: 'Acme Shop', service: 'shop-web', env: 'prod' });
    return { app, traffic: new ShopTraffic(kit.ctx, { token: app.clientToken, days: 7, rate: 0.6, seed: 20_261_214, log: kit.log }) };
  } catch (err) {
    // Another demo created it in the meantime.
    const again = await find();
    if (!again) throw err;
    return { app: again, traffic: null };
  }
}

/**
 * The RUM sessions that on-demand and CI runs of the browser test left on the shop. The SDK sees
 * window.__OPSVORN_SYNTHETICS__, marks the session synthetic and reports the test and the result. The
 * test signs in from the home page, then adds to cart and pays through the API: no browser test
 * ever sees the search, product or cart pages that most visitors use.
 */
async function testRunSessions(kit: DemoKit, token: string, test: TestRef, rand: Rand): Promise<number> {
  const app = await rumAppByToken(kit.ctx, token);
  if (!app) return 0;
  const now = Date.now();
  const runs = await kit.ctx.db
    .select({ id: syntheticRuns.id, device: syntheticRuns.device, locationId: syntheticRuns.locationId, status: syntheticRuns.status, startedAt: syntheticRuns.startedAt, createdAt: syntheticRuns.createdAt })
    .from(syntheticRuns)
    .where(and(eq(syntheticRuns.testId, test.id), inArray(syntheticRuns.status, ['passed', 'failed'])));
  let sessions = 0;
  for (const run of runs) {
    const at = (run.startedAt ?? run.createdAt).getTime();
    if (at < now - 7 * DAY) continue;
    const sessionId = crypto.randomBytes(16).toString('hex');
    const events: Json[] = [];
    const view = (path: string, start: number, spent: number, referrer?: string) => {
      const base = { session_id: sessionId, view_id: crypto.randomBytes(8).toString('hex'), view: { url: `${SHOP}${path}`, ...(referrer ? { referrer } : {}) } };
      const ttfb = Math.round(60 + rand() * 90);
      const fcp = ttfb + Math.round(250 + rand() * 300);
      events.push({ type: 'view', ts: start, ...base, loading_type: 'initial_load', active: false, time_spent: spent, loading_time: fcp + 120, ttfb, fcp, lcp: fcp + 180, cls: 0.01 });
      return {
        click: (ts: number, name: string, target: string) => events.push({ type: 'action', ts, ...base, action: { type: 'click', name, target } }),
        custom: (ts: number, name: string) => events.push({ type: 'action', ts, ...base, action: { type: 'custom', name } }),
      };
    };
    const home = view('/', at, 2400);
    home.click(at + 2300, 'Sign in', 'a#account-link');
    const account = view('/account', at + 2400, 3200, `${SHOP}/`);
    if (run.status === 'passed') {
      account.click(at + 4200, 'Sign in', 'button.btn.primary');
      account.custom(at + 4210, 'sign_in');
    }
    const batch = rumBatchSchema.parse({
      sdk: 'opsvorn-rum-js/1.0.0',
      service: 'shop-web',
      env: 'prod',
      context: { synthetics: { testId: test.id, resultId: run.id, location: run.locationId } },
      synthetic: true,
      events,
    });
    const res = await ingestRumBatch(kit.ctx, app, batch, { userAgent: run.device === 'iphone' ? DEVICE_PROFILES.iphone.userAgent : HEADLESS_UA, country: 'US', now, maxAgeMs: 8 * DAY });
    if (res.accepted) sessions++;
  }
  return sessions;
}

// ------------------------------------------------------------------ live: baselines and a preview deploy

/** Whether a Chromium the browser tests can launch is installed. */
async function chromiumAvailable(kit: DemoKit): Promise<boolean> {
  if (kit.ctx.config.browserExecutablePath) return existsSync(kit.ctx.config.browserExecutablePath);
  try {
    const { chromium } = await import('playwright-core');
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

/** The shop's next release: the same pages, but the product cards are blue. Proxies everything else. */
async function startPreviewShop(shopUrl: string): Promise<{ url: string; close(): void }> {
  const restyle = '.card{background:#ddf4ff;border-color:#54aeff}.card h3{color:#0969da}.card p{color:#1a7f37}';
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive'].includes(k)) headers[k] = v;
      const upstream = await fetch(`${shopUrl}${req.url ?? '/'}`, {
        method: req.method,
        headers,
        body: chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined,
        redirect: 'manual',
      });
      let body = Buffer.from(await upstream.arrayBuffer());
      const type = upstream.headers.get('content-type') ?? '';
      if (req.method === 'GET' && (req.url ?? '/').split('?')[0] === '/' && type.includes('text/html')) body = Buffer.from(body.toString('utf8').replace('</style>', `${restyle}</style>`));
      const out: Record<string, string> = {};
      upstream.headers.forEach((v, k) => {
        if (!['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive'].includes(k)) out[k] = v;
      });
      res.writeHead(upstream.status, { ...out, 'content-length': String(body.length), 'x-preview': 'pr-491' });
      res.end(body);
    })().catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: errorMessage(err) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

interface BatchReply {
  batch: { id: string; status: string };
  runs: Array<{ id: string; testType: string; status: string; device: string | null }>;
}

// ------------------------------------------------------------------ seed

export const seed: DemoSeed = async (kit) => {
  const { api, story } = kit;
  const now = Date.now();
  const browser = await chromiumAvailable(kit);
  const name = (p: { name?: string }, fallback: string) => p.name ?? fallback;
  const grace = name(story.people.grace, 'Grace Hopper');
  const alan = name(story.people.alan, 'Alan Turing');
  const katherine = name(story.people.katherine, 'Katherine Johnson');
  const ada = name(story.people.ada, 'Ada Lovelace');

  // Global variables: the shop's address, a shopper, their password and their second factor.
  await api('POST', '/synthetics/variables', { name: 'SHOP_URL', value: kit.shopUrl, description: 'Where the Acme shop runs; CI runs point tests at preview deploys instead' });
  const shopAddress = new URL(kit.shopUrl);
  await api('POST', '/synthetics/variables', { name: 'SHOP_HOST', value: shopAddress.hostname, description: "The shop's host, for network checks" });
  await api('POST', '/synthetics/variables', { name: 'SHOP_PORT', value: shopAddress.port || '80', description: "The shop's port, for network checks" });
  await api('POST', '/synthetics/variables', { name: 'SHOP_USER', value: 'synthetic@example.com', description: 'The shopper account synthetic tests sign in with' });
  await api('POST', '/synthetics/variables', { name: 'SHOP_PASSWORD', kind: 'secret', value: 'correct-horse-battery', description: "The synthetic shopper's password" });
  await api('POST', '/synthetics/variables', {
    name: 'SHOP_2FA',
    kind: 'totp',
    value: 'otpauth://totp/Acme%20Shop:synthetic%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=Acme%20Shop&digits=6&period=30',
    description: 'Second factor of the synthetic shopper: tests send {{ totp(\'SHOP_2FA\') }}',
  });

  const apiTest = await api<{ id: string; name: string }>('POST', '/monitors', {
    type: 'api',
    name: 'Checkout API flow',
    description: 'Checks the shop answers, signs in with a one-time code, searches, fills a cart and pays: the path every order takes.',
    intervalSeconds: 300,
    timeoutMs: 30_000,
    locations: ['local'],
    failureThreshold: 2,
    recoveryThreshold: 1,
    serviceId: story.services.checkout,
    severity: 'critical',
    channelIds: [story.opsChannelId],
    tags: ['checkout', 'smoke', 'team:payments'],
    runbookUrl: 'https://runbooks.example.com/checkout-api-flow',
    config: { steps: [SHOP_PORT_STEP, ...API_STEPS] },
  });
  // A token the API test produces, shared with the browser test (refreshed by re-running the API test).
  await api('POST', '/synthetics/variables', {
    name: 'SHOP_API_TOKEN',
    kind: 'from_test',
    secure: true,
    description: 'API token from the "Log in" step of Checkout API flow',
    fromTest: { testId: apiTest.id, variable: 'TOKEN', refreshSeconds: 3600 },
  });

  const browserTest = await api<{ id: string; name: string }>('POST', '/monitors', {
    type: 'browser',
    name: 'Storefront purchase',
    description: 'A shopper browses, searches, signs in and buys on a desktop and an iPhone; the product grid must look like its baseline.',
    intervalSeconds: 300,
    timeoutMs: 90_000,
    locations: ['local'],
    failureThreshold: 2,
    recoveryThreshold: 1,
    serviceId: story.services.checkout,
    severity: 'high',
    // Without a browser the test cannot run: keep it, but do not page anyone about it.
    channelIds: browser ? [story.opsChannelId] : [],
    enabled: browser,
    tags: ['storefront', 'checkout', 'smoke'],
    runbookUrl: 'https://runbooks.example.com/storefront',
    config: { devices: DEVICES, steps: BROWSER_STEPS },
  });
  const tests = {
    api: { id: apiTest.id, name: apiTest.name, type: 'api' as const },
    browser: { id: browserTest.id, name: browserTest.name, type: 'browser' as const },
  };

  // The base demo's older multi-step check is also tagged "checkout": it runs in the checkout suite, but does not block.
  const [legacy] = await kit.ctx.db.select({ id: monitors.id, name: monitors.name }).from(monitors).where(eq(monitors.name, 'Checkout flow (multi-step API)'));
  const smoke = await api<{ id: string; name: string }>('POST', '/synthetics/suites', {
    name: 'Smoke',
    description: 'Every test tagged smoke: runs on every push to main and before each deploy.',
    selector: { tagQuery: 'smoke' },
  });
  const checkout = await api<{ id: string; name: string }>('POST', '/synthetics/suites', {
    name: 'Checkout',
    description: 'Everything that touches checkout, for pull requests that change it. Retries once to ride out flaky networks.',
    selector: { tagQuery: 'checkout' },
    overrides: { retries: { count: 1, intervalMs: 2000 } },
    rules: legacy ? { [legacy.id]: 'non_blocking' } : {},
  });
  await api('POST', '/api-keys', { name: 'GitHub Actions (synthetics)', role: 'responder' });
  // A private location for tests of internal apps, waiting for its first runner (Locations > Install).
  await api('POST', '/locations', { id: 'acme-hq', name: 'Acme HQ network', region: 'On premises (London)' }).catch((err: unknown) => {
    if (!/already exists/.test(errorMessage(err))) throw err;
  });

  const results = await backfill(kit, tests, now);

  const legacyRef: TestRef | null = legacy ? { id: legacy.id, name: legacy.name, type: 'api', legacy: true } : null;
  const smokeTests = [{ test: tests.api }, { test: tests.browser }];
  const checkoutTests = [...(legacyRef ? [{ test: legacyRef, blocking: false }] : []), { test: tests.api }, { test: tests.browser }];
  const preview = (pr: number) => ({ startUrlSubstitution: { pattern: '^https?://[^/]+', replacement: `https://pr-${pr}.preview.acme.example` } });
  const ci = (n: number, m: CiMetadata): CiMetadata => ({ provider: 'github', repository: REPO, pipelineUrl: `${PIPELINES}/${n}`, ...m });
  const smokeSuite = { id: smoke.id, name: smoke.name, retries: 0 };
  const checkoutSuite = { id: checkout.id, name: checkout.name, retries: 1 };
  const runs = await fabricateBatches(kit, [
    {
      at: now - 3 * DAY + 2 * HOUR,
      source: 'ci',
      suite: smokeSuite,
      createdBy: ada,
      tests: smokeTests,
      metadata: ci(9_120_331, { branch: 'main', commit: sha('search-v4'), commitMessage: 'Bump the search index to v4', author: alan, jobName: 'deploy / synthetics' }),
    },
    {
      at: now - 2 * DAY - 6 * HOUR,
      source: 'ci',
      suite: checkoutSuite,
      createdBy: ada,
      tests: checkoutTests,
      overrides: preview(476),
      metadata: ci(9_131_872, { branch: 'fix/search-latency', commit: sha('facets'), commitMessage: 'Cache search facets for 60 seconds', author: grace, pullRequest: '476', jobName: 'preview / synthetics' }),
    },
    {
      at: now - 2 * DAY - 3 * HOUR,
      source: 'ci',
      suite: smokeSuite,
      createdBy: ada,
      tests: smokeTests,
      metadata: ci(9_132_410, { branch: 'main', commit: sha('merge-476'), commitMessage: 'Merge pull request #476 from acme/fix/search-latency', author: grace, jobName: 'deploy / synthetics' }),
    },
    {
      at: now - DAY - 5 * HOUR,
      source: 'ci',
      suite: checkoutSuite,
      createdBy: ada,
      tests: checkoutTests,
      overrides: preview(482),
      declined: true,
      flakyDesktop: true,
      metadata: ci(9_140_006, { branch: 'feat/express-checkout', commit: sha('express-1'), commitMessage: 'Add express checkout with saved cards', author: katherine, pullRequest: '482', jobName: 'preview / synthetics' }),
    },
    {
      at: now - DAY - 2 * HOUR,
      source: 'ci',
      suite: checkoutSuite,
      createdBy: ada,
      tests: checkoutTests,
      overrides: preview(482),
      metadata: ci(9_140_771, { branch: 'feat/express-checkout', commit: sha('express-2'), commitMessage: "Use the saved card's billing address for express checkout", author: katherine, pullRequest: '482', jobName: 'preview / synthetics' }),
    },
    {
      at: now - 20 * HOUR,
      source: 'ci',
      suite: smokeSuite,
      createdBy: ada,
      tests: smokeTests,
      metadata: ci(9_141_208, { branch: 'main', commit: sha('merge-482'), commitMessage: 'Merge pull request #482 from acme/feat/express-checkout', author: katherine, jobName: 'deploy / synthetics' }),
    },
    {
      at: now - 9 * HOUR,
      source: 'manual',
      createdBy: grace,
      tests: [{ test: tests.browser }],
      metadata: {},
    },
    {
      at: now - 4 * HOUR,
      source: 'ci',
      suite: smokeSuite,
      createdBy: ada,
      tests: smokeTests,
      metadata: ci(9_150_664, { branch: 'main', commit: sha('sdk-7.2'), commitMessage: 'Upgrade the payments SDK to 7.2', author: alan, jobName: 'deploy / synthetics' }),
    },
  ]);

  // The scheduler would run the browser test right away; leave the browser to the startup runs below.
  if (browser) await kit.ctx.db.update(monitors).set({ nextRunAt: new Date(Date.now() + 3 * MINUTE) }).where(eq(monitors.id, tests.browser.id));

  let stopped = false;
  let previewShop: { url: string; close(): void } | null = null;
  let traffic: ShopTraffic | null = null;
  const waitFor = async (id: string): Promise<BatchReply | null> => {
    for (let i = 0; i < 30 && !stopped; i++) {
      const r = await api<BatchReply>('GET', `/synthetics/ci/batches/${id}?wait=10`);
      if (r.batch.status !== 'running') return r;
    }
    return null;
  };

  return {
    lines: [
      `Synthetics:   an API test and a 2-device browser test of the shop, 7 global variables (a TOTP seed`,
      `              and a token from a test), 2 suites, ${runs} CI runs, ${results} scheduled results (/synthetics)`,
      `              and a private location waiting for its runner (/locations)`,
      `              RUM coverage: the shop pages real visitors use that no browser test visits (/synthetics/coverage)`,
      browser
        ? `              PR #491 (a preview deploy) fails its visual check once the startup run sets baselines (/synthetics/ci)`
        : `              Install Chromium (pnpm exec playwright-core install chromium) to run the browser test`,
    ],
    start() {
      // The shop's real visitors, and the RUM sessions of the browser test's runs.
      void (async () => {
        const shop = await shopRumApp(kit);
        if (stopped) return;
        await testRunSessions(kit, shop.app.clientToken, tests.browser, prng(2_026_121));
        traffic = shop.traffic;
        if (!traffic || stopped) return;
        await traffic.backfill();
        if (!stopped) traffic.start();
      })().catch((err: unknown) => kit.log(`Synthetics RUM coverage demo failed: ${errorMessage(err)}`));

      if (!browser) return;
      void (async () => {
        // 1. Run the smoke suite: its first screenshots become the visual baselines, and lend the
        //    fabricated history its pictures.
        const startedAt = new Date();
        const first = await api<BatchReply & { batch: { id: string } }>('POST', `/synthetics/suites/${smoke.id}/run`, {});
        const done = await waitFor(first.batch.id);
        if (!done || stopped) return;
        let accepted = 0;
        const shots = new Map<string, Array<string | undefined>>();
        for (const run of done.runs.filter((r) => r.testType === 'browser' && r.status === 'passed')) {
          const detail = await api<{ details?: SyntheticDetails }>('GET', `/synthetics/runs/${run.id}`);
          const steps = detail.details?.steps ?? [];
          shots.set(run.device ?? 'desktop', steps.map((s) => s.screenshot));
          for (let i = 0; i < steps.length && !stopped; i++) {
            if (!steps[i]!.visual?.newBaseline) continue;
            await api('POST', `/synthetics/runs/${run.id}/baselines`, { step: i, ...(run.device ? { device: run.device } : {}) });
            accepted++;
          }
        }
        if (shots.size && !stopped) await lendScreenshots(kit, tests.browser.id, shots, startedAt);
        if (!accepted || stopped) return;

        // 2. A pull request restyles the product cards: its preview deploy fails the visual check.
        previewShop = await startPreviewShop(kit.shopUrl);
        await sleep(1500);
        if (stopped) return;
        const escaped = kit.shopUrl.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
        await api('POST', '/synthetics/ci/batches', {
          suite: checkout.name,
          overrides: { startUrlSubstitution: { pattern: `^${escaped}`, replacement: previewShop.url } },
          metadata: ci(9_158_302, {
            branch: 'feat/product-card-redesign',
            commit: sha('cards'),
            commitMessage: 'Redesign product cards',
            author: katherine,
            pullRequest: '491',
            jobName: 'preview / synthetics',
          }),
        });
      })().catch((err: unknown) => kit.log(`Synthetics demo runs failed: ${errorMessage(err)}`));
    },
    async stop() {
      stopped = true;
      previewShop?.close();
      await traffic?.stop();
    },
  };
};
