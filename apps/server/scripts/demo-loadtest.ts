// Load testing demo data (called by scripts/demo.ts through demo-pillars.ts, and by dev-loadtest.ts).
//
// The story: checkout 2.15.0, deployed 3h07m before the demo starts, added a SELECT … FOR UPDATE on
// the order row. The load test CI runs after every checkout deploy failed on it: "Place order" p95
// went from ~170 ms on the 2.14.3 baseline to ~600 ms at 60 VUs. Grace then ran a breakpoint search,
// which found that 2.15.0 holds 15 iterations/s and breaks at 20. A nightly smoke test (5 VUs, too
// few to queue on the lock) passes every night and pages checkout's on-call when it fails, and
// Katherine stopped a search spike test early. The storefront k6 script from the team's old CI
// setup sits next to them, imported unchanged.
//
// Past runs are simulated through the real aggregator (RunStats) and judged by the real threshold,
// summary and breaking-point code, so their summaries, per-second charts, comparisons and verdicts
// are exactly what real runs of these tests would store.
import { eq } from 'drizzle-orm';
import { describeAssertion } from '../src/checks/assertions';
import { loadTestPoints, loadTestRuns, loadTests, locations as locationsTable } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { afterRunFinished, recordRunStarted } from '../src/loadtest/effects';
import { normalizeConfig, type RunRow, type TestRow } from '../src/loadtest/model';
import { breakingPoint, judgeWindow } from '../src/loadtest/runs';
import { buildSummary, evaluateThresholds, RunStats, type TickPoint } from '../src/loadtest/stats';
import {
  arrivalRateAt,
  type BreakpointOptions,
  breakpointConfig,
  breakpointSteps,
  type FlowStep,
  formatDuration,
  formatMs,
  type HttpStep,
  type LoadTestConfig,
  planTotals,
  type RunMode,
  type RunPoint,
  type RunStatus,
  type RunStopping,
  type RunSummary,
  type RunTrigger,
  targetVusAt,
  testDuration,
  type Think,
} from '../src/shared/loadtest';
import type { Assertion } from '../src/shared/types';
import type { DemoSeed } from './demo-kit';
import type { DemoApi } from './demo-observability';

type Json = Record<string, any>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

interface Person {
  id: string | null;
  name?: string;
}

export interface LoadTestSeedInput {
  ctx: Ctx;
  /** Signed in as an admin; paths without /api/ get the /api/v1 prefix. */
  api: DemoApi;
  /** The fake shop every test targets (http://127.0.0.1:port). */
  shopUrl: string;
  /** "Now" in the story (ms). */
  start: number;
  /** When checkout 2.15.0 (the lock regression) shipped; default 3h07m before `start`. */
  deployAt?: number;
  /** On-call services: checkout's is paged by the nightly test, search is the spike test's. */
  services: { checkout: string | null; search?: string | null };
  /** A webhook channel for run notifications. */
  channelId: string | null;
  people: { grace?: Person; katherine?: Person };
  log?: (message: string) => void;
}

export interface LoadTestSeedResult {
  lines: string[];
  tests: { checkout: string; nightly: string; search: string | null; storefront: string | null };
  runs: number;
}

// ---------------------------------------------------------------- randomness (deterministic)

class Rng {
  private a: number;
  private spare: number | null = null;

  constructor(seed: number) {
    this.a = seed >>> 0;
  }

  /** mulberry32 */
  next(): number {
    this.a = (this.a + 0x6d2b79f5) >>> 0;
    let t = this.a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  }

  uniform(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  gauss(): number {
    if (this.spare !== null) {
      const s = this.spare;
      this.spare = null;
      return s;
    }
    let u = 0;
    while (u === 0) u = this.next();
    const r = Math.sqrt(-2 * Math.log(u));
    const v = 2 * Math.PI * this.next();
    this.spare = r * Math.sin(v);
    return r * Math.cos(v);
  }

  lognormal(median: number, sigma: number): number {
    return median * Math.exp(sigma * this.gauss());
  }

  poisson(mean: number): number {
    if (mean <= 0) return 0;
    if (mean > 30) return Math.max(0, Math.round(mean + Math.sqrt(mean) * this.gauss()));
    const limit = Math.exp(-mean);
    let k = 0;
    let p = 1;
    do {
      k++;
      p *= this.next();
    } while (p > limit);
    return k - 1;
  }
}

// ---------------------------------------------------------------- how the shop behaves

/** One step's server behaviour as a function of the load (iterations started per second). */
interface StepBehavior {
  median: (rate: number) => number;
  sigma: (rate: number) => number;
  status: number;
  bytesIn: number;
  bytesOut: number;
  html?: boolean;
  errors?: { rate: (rate: number) => number; status: number; body: string };
}

const flat = (ms: number) => () => ms;

/** 2.15.0 runs out of lock capacity a little above 17 iterations/s: latency climbs steeply past it. */
const knee = (rate: number) => 1 + Math.max(0, rate - 17) ** 2 / 16;

function checkoutBehavior(prefix: string, version: string): Record<string, StepBehavior> {
  const base: Record<string, StepBehavior> = {
    [`${prefix}-home`]: { median: flat(98), sigma: flat(0.2), status: 200, bytesIn: 1250, bytesOut: 180, html: true },
    [`${prefix}-login`]: { median: flat(60), sigma: flat(0.18), status: 200, bytesIn: 190, bytesOut: 330 },
    [`${prefix}-cart`]: { median: flat(50), sigma: flat(0.2), status: 201, bytesIn: 170, bytesOut: 310 },
  };
  const order: StepBehavior =
    version === '2.15.0'
      ? {
          median: (r) => 118 + 142 * (r / 15.4) * knee(r),
          sigma: (r) => 0.22 + 0.33 * Math.min(1, r / 15.4),
          status: 200,
          bytesIn: 210,
          bytesOut: 300,
          errors: {
            // Lock wait timeouts: rare at peak (60 VUs ≈ 15 iterations/s), common once the lock saturates.
            rate: (r) => (r < 17 ? 0.003 * Math.min(1, r / 15.4) : Math.min(0.2, 0.003 + 0.004 * (r - 17))),
            status: 500,
            body: '{"error":"Lock wait timeout exceeded; try restarting transaction"}',
          },
        }
      : {
          median: (r) => (version === '2.14.2' ? 124 : 118) * (1 + (0.03 * r) / 16),
          sigma: flat(0.22),
          status: 200,
          bytesIn: 210,
          bytesOut: 300,
          errors: { rate: flat(0.0002), status: 502, body: 'upstream connect error or disconnect/reset before headers. reset reason: connection termination' },
        };
  return { ...base, [`${prefix}-order`]: order };
}

const searchBehavior: Record<string, StepBehavior> = {
  'search-q': { median: (r) => 520 * (1 + 0.9 * (r / 16.7) ** 2), sigma: flat(0.2), status: 200, bytesIn: 2400, bytesOut: 190 },
};

// ---------------------------------------------------------------- the tests

const status = (code: number): Assertion => ({ source: 'status', operator: 'eq', target: code });

const SHOPPERS = [
  'email,password',
  'ava.reed@example.com,demo-shopper-1',
  'noah.patel@example.com,demo-shopper-2',
  'mia.chen@example.com,demo-shopper-3',
  'liam.okafor@example.com,demo-shopper-4',
  'zoe.martin@example.com,demo-shopper-5',
  'omar.haddad@example.com,demo-shopper-6',
  'ines.costa@example.com,demo-shopper-7',
  'yuki.tanaka@example.com,demo-shopper-8',
].join('\n');

function checkoutFlow(prefix: string, opts: { loginBody: string; apiKey?: boolean }): FlowStep[] {
  const auth = { name: 'Authorization', value: 'Bearer {{token}}' };
  return [
    { kind: 'http', id: `${prefix}-home`, name: 'Home page', method: 'GET', url: '/', checks: [status(200)], think: { min: 0.5, max: 1.5 } },
    {
      kind: 'http',
      id: `${prefix}-login`,
      name: 'Log in',
      method: 'POST',
      url: '/api/login',
      headers: opts.apiKey ? [{ name: 'X-Api-Key', value: '{{secrets.SHOP_API_KEY}}' }] : [],
      bodyType: 'json',
      body: opts.loginBody,
      checks: [status(200)],
      extract: [{ name: 'token', source: 'json', path: '$.token' }],
      think: { min: 0.3, max: 0.8 },
    },
    {
      kind: 'group',
      id: `${prefix}-checkout`,
      name: 'Checkout',
      steps: [
        {
          kind: 'http',
          id: `${prefix}-cart`,
          name: 'Add to cart',
          method: 'POST',
          url: '/api/cart',
          headers: [auth],
          bodyType: 'json',
          body: '{"sku":"{{$randomItem(TENT-2P,BOOTS-42,JACKET-M)}}","qty":{{$randomInt(1,3)}}}',
          checks: [status(201)],
          extract: [{ name: 'cartId', source: 'json', path: '$.cartId' }],
          think: { min: 0.5, max: 1.5 },
        },
        {
          kind: 'http',
          id: `${prefix}-order`,
          name: 'Place order',
          method: 'POST',
          url: '/api/checkout',
          headers: [auth],
          bodyType: 'json',
          body: '{"cartId":"{{cartId}}"}',
          checks: [status(200), { source: 'json', property: '$.status', operator: 'eq', target: 'confirmed' }],
          think: { min: 0.5, max: 1 },
        },
      ],
    },
  ];
}

function checkoutTest(shopUrl: string): LoadTestConfig {
  return {
    baseUrl: shopUrl,
    variables: {},
    scenarios: [
      {
        name: 'shoppers',
        executor: {
          type: 'ramping-vus',
          startVUs: 0,
          stages: [
            { duration: 60, target: 60 },
            { duration: 180, target: 60 },
            { duration: 60, target: 0 },
          ],
          gracefulRampDown: 30,
        },
        flow: checkoutFlow('co', { loginBody: '{"email":"{{email}}","password":"{{password}}"}', apiKey: true }),
        data: { file: 'shoppers.csv', mode: 'shared', order: 'sequential' },
      },
    ],
    thresholds: [
      { metric: 'http_req_duration', condition: 'p(95)<500' },
      { metric: 'http_req_duration{step:"Place order"}', condition: 'p(95)<400' },
      { metric: 'http_req_failed', condition: 'rate<0.01' },
      { metric: 'checks', condition: 'rate>0.99' },
    ],
    dataFiles: [{ name: 'shoppers.csv', content: SHOPPERS }],
    options: { maxErrorRate: 25 },
  };
}

function nightlyTest(shopUrl: string): LoadTestConfig {
  return {
    baseUrl: shopUrl,
    variables: { domain: 'acme.example' },
    scenarios: [
      {
        name: 'smoke',
        executor: { type: 'constant-vus', vus: 5, duration: 60 },
        flow: checkoutFlow('smoke', { loginBody: '{"email":"smoke+{{$vu}}@{{domain}}","password":"{{$randomString(12)}}"}' }),
      },
    ],
    thresholds: [
      { metric: 'http_req_duration', condition: 'p(95)<800' },
      { metric: 'http_req_failed', condition: 'rate<0.01' },
      { metric: 'checks', condition: 'rate>0.99' },
    ],
    dataFiles: [],
    options: {},
  };
}

function searchTest(shopUrl: string): LoadTestConfig {
  return {
    baseUrl: shopUrl,
    variables: {},
    scenarios: [
      {
        name: 'searchers',
        executor: {
          type: 'ramping-vus',
          startVUs: 0,
          stages: [
            { duration: 20, target: 40 },
            { duration: 60, target: 40 },
            { duration: 20, target: 0 },
          ],
        },
        flow: [
          {
            kind: 'http',
            id: 'search-q',
            name: 'Search',
            method: 'GET',
            url: '/api/search?q={{$randomItem(tent,boots,jacket,stove,headlamp)}}',
            checks: [status(200)],
            think: { min: 1, max: 2 },
          },
        ],
      },
    ],
    thresholds: [
      { metric: 'http_req_duration', condition: 'p(95)<700' },
      { metric: 'http_req_failed', condition: 'rate<0.01' },
    ],
    dataFiles: [],
    options: {},
  };
}

/** A k6 script brought over from the team's old k6 setup, unchanged: Opsvorn reads its options and runs it. */
export const STOREFRONT_SCRIPT = `import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { randomItem } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

const BASE = __ENV.BASE_URL;
const TERMS = ['tent', 'boots', 'jacket', 'stove', 'headlamp'];
const JSON_HEADERS = { 'Content-Type': 'application/json' };

export const options = {
  scenarios: {
    browsers: {
      executor: 'constant-vus',
      vus: 5,
      duration: '30s',
    },
    buyers: {
      executor: 'constant-arrival-rate',
      exec: 'buy',
      rate: 2,
      timeUnit: '1s',
      duration: '30s',
      preAllocatedVUs: 4,
      maxVUs: 10,
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{name:Place order}': ['p(95)<400'],
    checks: ['rate>0.99'],
  },
};

export function setup() {
  const res = http.get(\`\${BASE}/api/health\`);
  check(res, { 'shop is up': (r) => r.status === 200 });
}

export default function () {
  group('Browse', () => {
    http.get(\`\${BASE}/\`, { tags: { name: 'Home page' } });
    const res = http.get(\`\${BASE}/api/search?q=\${randomItem(TERMS)}\`, { tags: { name: 'Search' } });
    check(res, { 'search answered': (r) => r.status === 200 });
  });
  sleep(1);
}

export function buy() {
  const login = http.post(\`\${BASE}/api/login\`, JSON.stringify({ email: \`k6+\${__VU}@acme.example\`, password: 'demo' }), {
    headers: JSON_HEADERS,
    tags: { name: 'Log in' },
  });
  const params = { headers: { ...JSON_HEADERS, Authorization: \`Bearer \${login.json('token')}\` } };
  const cart = http.post(\`\${BASE}/api/cart\`, JSON.stringify({ sku: randomItem(['TENT-2P', 'BOOTS-42']), qty: 1 }), {
    ...params,
    tags: { name: 'Add to cart' },
  });
  check(cart, { 'cart created': (r) => r.status === 201 });
  const order = http.post(\`\${BASE}/api/checkout\`, JSON.stringify({ cartId: cart.json('cartId') }), {
    ...params,
    tags: { name: 'Place order' },
  });
  check(order, { 'order confirmed': (r) => r.json('status') === 'confirmed' });
}
`;

// ---------------------------------------------------------------- simulating a run

interface Simulation {
  stats: RunStats;
  points: TickPoint[];
  durationSec: number;
  stopping: RunStopping | null;
}

const thinkSec = (rng: Rng, t: Think | null | undefined) => (t ? rng.uniform(t.min, Math.max(t.min, t.max ?? t.min)) : 0);
const thinkMean = (t: Think | null | undefined) => (t ? (t.min + Math.max(t.min, t.max ?? t.min)) / 2 : 0);

function asRunPoint(p: TickPoint): RunPoint {
  return {
    t: p.at,
    el: p.el,
    vus: p.vus,
    reqs: p.reqs,
    failed: p.failed,
    iterations: p.iters,
    dropped: p.dropped,
    bytesIn: p.bin,
    bytesOut: p.bout,
    checksPass: p.cp,
    checksFail: p.cf,
    avg: p.avg,
    p50: p.p50,
    p90: p.p90,
    p95: p.p95,
    p99: p.p99,
    max: p.max,
  };
}

/**
 * Plays a run second by second: iterations start at the executor's pace (VUs over the iteration
 * time, or the arrival rate), each request lands in the second it completes, and every second is
 * closed into a point exactly as the engine does. Breakpoint runs are judged step by step and stop
 * at the first step that breaks, like real ones.
 */
function simulate(o: {
  config: LoadTestConfig;
  behavior: Record<string, StepBehavior>;
  startedAt: number;
  seed: number;
  shopUrl: string;
  breakpoint?: BreakpointOptions;
  stopAfter?: { sec: number; name: string };
}): Simulation {
  const rng = new Rng(o.seed);
  const sc = o.config.scenarios[0]!;
  const ex = sc.executor;
  const open = ex.type === 'constant-arrival-rate' || ex.type === 'ramping-arrival-rate';
  const keepHist = Boolean(o.breakpoint);
  const stats = new RunStats();
  stats.startedAt = o.startedAt;

  const http: HttpStep[] = [];
  const walk = (steps: FlowStep[], group: string) => {
    for (const s of steps) {
      if (s.kind === 'group') walk(s.steps, `${group}::${s.name}`);
      else if (s.kind === 'http') {
        http.push(s);
        stats.step(sc.name, group, s.id, s.name, s.method);
      }
    }
  };
  walk(sc.flow, '');
  const aggOf = (s: HttpStep) => stats.steps.get(RunStats.stepKey(sc.name, s.id))!;
  const checkNames = new Map(http.map((s) => [s.id, (s.checks ?? []).map((a) => describeAssertion(a))]));
  const iterationSec = (rate: number) =>
    http.reduce((n, s) => {
      const b = o.behavior[s.id]!;
      const sigma = b.sigma(rate);
      return n + (b.median(rate) * Math.exp((sigma * sigma) / 2)) / 1000 + thinkMean(s.think);
    }, 0);

  // Events land in the second they happen; iteration ends are counted to know what a stop interrupts.
  const buckets: Array<Array<() => void>> = [];
  const iterationEnds: number[] = [];
  const bucket = (sec: number) => {
    const i = Math.max(0, Math.floor(sec));
    while (buckets.length <= i) {
      buckets.push([]);
      iterationEnds.push(0);
    }
    return i;
  };

  const request = (s: HttpStep, t: number, rate: number): number => {
    const b = o.behavior[s.id]!;
    const agg = aggOf(s);
    const err = b.errors && rng.chance(b.errors.rate(rate)) ? b.errors : null;
    const code = err ? err.status : b.status;
    const target = Math.max(1, rng.lognormal(b.median(rate), b.sigma(rate)));
    const sending = rng.uniform(0.02, 0.07);
    const receiving = b.html ? rng.uniform(0.2, 0.9) : rng.uniform(0.04, 0.25);
    const waiting = Math.max(0.1, target - sending - receiving);
    const fresh = rng.chance(0.008);
    const timings = { blocked: rng.uniform(0.005, 0.04), connecting: fresh ? rng.uniform(0.15, 0.45) : 0, tls: 0, sending, waiting, receiving };
    const duration = sending + waiting + receiving;
    const bytesIn = err ? err.body.length + 160 : Math.round(b.bytesIn * rng.uniform(0.97, 1.03));
    const end = t + duration / 1000;
    const at = o.startedAt + Math.round(end * 1000);
    const url = `${o.shopUrl}${s.url}`;
    const names = checkNames.get(s.id)!;
    buckets[bucket(end)]!.push(() => {
      stats.request(agg, { status: code, failed: Boolean(err), duration, ...timings, bytesIn, bytesOut: b.bytesOut });
      if (err) {
        stats.error(code >= 500 ? 'http_5xx' : 'http_4xx', s.name, {
          at,
          method: s.method,
          url,
          status: code,
          message: `HTTP ${code} (expected ${s.expectedStatus?.trim() || '200-399'})`,
          response: err.body,
        });
      }
      (s.checks ?? []).forEach((a, i) => {
        stats.check(agg, names[i]!, !err);
        if (err) stats.error('check', s.name, { at, method: s.method, url, status: code, message: `Check failed: ${names[i]} (actual: ${a.source === 'status' ? code : 'missing'})` });
      });
    });
    return end + thinkSec(rng, s.think);
  };

  const iteration = (t0: number, rate: number) => {
    const play = (steps: FlowStep[], group: string, t: number): number => {
      for (const s of steps) {
        if (s.kind === 'group') {
          const path = `${group}::${s.name}`;
          const begin = t;
          t = play(s.steps, path, t);
          const ms = (t - begin) * 1000;
          buckets[bucket(t)]!.push(() => stats.group(sc.name, path, ms));
        } else if (s.kind === 'http') t = request(s, t, rate);
        else if (s.kind === 'sleep') t += thinkSec(rng, s.think);
      }
      return t;
    };
    const end = play(sc.flow, '', t0);
    const ms = (end - t0) * 1000;
    const i = bucket(end);
    buckets[i]!.push(() => stats.iteration(sc.name, ms));
    iterationEnds[i]!++;
  };

  const planned = testDuration(o.config.scenarios);
  const bpSteps = o.breakpoint ? breakpointSteps(o.breakpoint) : [];
  const maxVus = open ? Math.max(1, ex.maxVUs ?? ex.preAllocatedVUs ?? 1) : Infinity;
  let judged = 0;
  let stopping: RunStopping | null = null;
  const points: TickPoint[] = [];
  let s = 0;
  for (; ; s++) {
    const mid = s + 0.5;
    let rate = 0;
    let vus = 0;
    if (s < planned) {
      if (open) {
        rate = arrivalRateAt(ex, mid);
        vus = Math.min(maxVus, Math.ceil(rate * iterationSec(rate)));
      } else {
        vus = targetVusAt(ex, mid);
        if (vus > 0) {
          rate = vus / 3.6;
          for (let k = 0; k < 4; k++) rate = vus / iterationSec(rate);
        }
      }
      const n = rng.poisson(rate);
      for (let k = 0; k < n; k++) iteration(s + rng.next(), rate);
    }
    bucket(s);
    for (const ev of buckets[s]!) ev();
    buckets[s] = [];
    stats.observeVus(vus);
    points.push(stats.takeTick(o.startedAt + s * 1000, s + 1, vus, keepHist));
    const el = s + 1;

    if (o.stopAfter && el >= o.stopAfter.sec) {
      stopping = { by: 'user', reason: `Stopped by ${o.stopAfter.name}`, at: o.startedAt + el * 1000, name: o.stopAfter.name };
      break;
    }
    let broke: string | null = null;
    while (!broke && judged < bpSteps.length && bpSteps[judged]!.to <= el) {
      const w = bpSteps[judged]!;
      judged++;
      const j = judgeWindow(o.config, w.target, points.filter((p) => p.el > w.from + 1 && p.el <= w.to).map(asRunPoint));
      if (j && !j.ok) broke = `Breaking point at ${w.target} iterations/s: ${j.failing.join(', ')}`;
    }
    if (broke) {
      stopping = { by: 'breakpoint', reason: broke, at: o.startedAt + el * 1000 };
      break;
    }
    if (el >= planned && buckets.slice(s + 1).every((b) => b.length === 0)) break;
  }
  // Iterations still in flight when a run is stopped are interrupted.
  for (let i = s + 1; i < iterationEnds.length; i++) for (let k = 0; k < iterationEnds[i]!; k++) stats.iteration(sc.name, 0, true);
  const durationSec = s + 1;
  stats.elapsed = durationSec;
  stats.endedAt = o.startedAt + durationSec * 1000;
  return { stats, points, durationSec, stopping };
}

// ---------------------------------------------------------------- storing a run

interface SeedRun {
  test: TestRow;
  startAt: number;
  trigger: RunTrigger;
  by?: Person | null;
  byName?: string | null;
  version?: string | null;
  commit?: string | null;
  note?: string | null;
  breakpoint?: BreakpointOptions;
  stopAfter?: { sec: number; name: string };
  behavior: Record<string, StepBehavior>;
  seed: number;
}

/** The stored form of a second, as the run sink writes it. */
function pointData(p: TickPoint, keepHist: boolean): Record<string, unknown> {
  const { at: _at, el: _el, h, sh: _sh, ...rest } = p;
  return keepHist && h ? { ...rest, h } : rest;
}

async function storeRun(ctx: Ctx, r: SeedRun, shopUrl: string, locationName: string): Promise<RunRow> {
  const loc = ctx.config.locationId;
  const mode: RunMode = r.breakpoint ? 'breakpoint' : 'test';
  const overrides: Record<string, unknown> = {
    ...(r.version ? { version: r.version } : {}),
    ...(r.commit ? { commit: r.commit } : {}),
    ...(r.note ? { note: r.note } : {}),
    ...(r.breakpoint ? { breakpoint: r.breakpoint } : {}),
  };
  const config = r.breakpoint ? breakpointConfig(normalizeConfig(r.test.config), r.breakpoint) : normalizeConfig(r.test.config);
  const createdAt = Math.floor(r.startAt / 1000) * 1000;
  const startedAt = createdAt + 2000;
  const sim = simulate({ config, behavior: r.behavior, startedAt, seed: r.seed, shopUrl, breakpoint: r.breakpoint, stopAfter: r.stopAfter });

  // What finishRun does with the snapshot the engine reports.
  const snapshot = sim.stats.toJSON();
  const stats = RunStats.fromSnapshots([{ snapshot, location: loc }]);
  const { durationSec, stopping } = sim;
  const thresholds = evaluateThresholds(stats, config.thresholds, { elapsedSec: durationSec, byLocation: new Map([[loc, stats]]) });
  const own = buildSummary(stats, { durationSec, thresholds: [], locations: [] });
  const summary = buildSummary(stats, {
    durationSec,
    thresholds,
    locations: [{ id: loc, name: locationName, status: 'succeeded', reqs: own.reqs, rps: own.rps, failRate: own.failRate, p95: own.timings.duration.p95, vusMax: own.vusMax, error: null }],
  });
  const failing = thresholds.some((t) => !t.ok);
  const runStatus: RunStatus = stopping?.by === 'user' ? 'stopped' : 'completed';
  const result = mode === 'breakpoint' ? null : runStatus === 'stopped' ? (failing ? 'failed' : null) : failing ? 'failed' : 'passed';
  const totals = stats.totals();
  const endedAt = startedAt + durationSec * 1000;
  const finishedAt = endedAt + 1400;
  const plan = planTotals(config.scenarios);
  const who = r.by?.name || r.byName ? ` by ${r.by?.name ?? r.byName}` : r.trigger === 'schedule' ? ' by its schedule' : r.trigger === 'api' ? ' through the API' : '';
  const verdict = result ?? runStatus;
  const open = config.scenarios[0]?.executor.type.includes('arrival');
  const logs: Array<Record<string, unknown>> = [
    {
      at: createdAt + 300,
      level: 'info',
      message: `Run #? started${who}: ${plan.vus} VUs${plan.rps ? `, up to ${Math.round(plan.rps)} req/s` : ''}, ${formatDuration(plan.durationSec)}, 1 location (${loc})`,
    },
    {
      at: startedAt + 40,
      level: 'info',
      message: `Starting 1 scenario(s) at ${loc} for about ${Math.round(testDuration(config.scenarios))}s${open ? ` (${config.scenarios[0]?.executor.preAllocatedVUs ?? 1} pre-allocated VUs)` : ''}`,
      location: loc,
    },
    ...(stopping ? [{ at: stopping.at, level: 'warn', message: stopping.reason }] : []),
    ...(stopping && stopping.by !== 'user' ? [{ at: stopping.at + 20, level: 'warn', message: `Aborting: ${stopping.reason}`, location: loc }] : []),
    {
      at: endedAt,
      level: 'info',
      message: `Finished after ${durationSec.toFixed(1)}s: ${totals.reqs} requests (${totals.failed} failed), ${totals.iterations} iterations`,
      location: loc,
    },
    {
      at: finishedAt,
      level: result === 'failed' ? 'error' : 'info',
      message: `Run ${verdict}: ${summary.reqs} requests in ${formatDuration(durationSec)}, ${summary.rps.toFixed(1)} req/s, p95 ${formatMs(summary.timings.duration.p95)}, ${(summary.failRate * 100).toFixed(2)}% failed`,
    },
  ];
  const live = {
    elapsed: durationSec,
    planned: testDuration(config.scenarios),
    stage: null,
    vus: 0,
    rps: 0,
    p95: null,
    failRate: totals.reqs ? totals.failed / totals.reqs : 0,
    thresholds,
    locations: { [loc]: { status: 'succeeded', elapsed: durationSec, vus: 0, reqs: totals.reqs, failed: totals.failed, rps: 0, p95: null } },
    stopping,
    updatedAt: finishedAt,
  };

  const existing = await ctx.db.select({ n: loadTestRuns.number }).from(loadTestRuns).where(eq(loadTestRuns.testId, r.test.id));
  const number = Math.max(0, ...existing.map((e) => e.n)) + 1;
  logs[0]!.message = String(logs[0]!.message).replace('#?', `#${number}`);
  const [row] = await ctx.db
    .insert(loadTestRuns)
    .values({
      testId: r.test.id,
      number,
      status: runStatus,
      result,
      trigger: r.trigger,
      mode,
      startedBy: r.by?.id ?? null,
      startedByName: r.by?.name ?? r.byName ?? (r.trigger === 'schedule' ? 'Schedule' : null),
      version: r.version ?? null,
      commit: r.commit ?? null,
      note: r.note ?? null,
      config: config as unknown as Record<string, unknown>,
      overrides,
      locations: [loc],
      locationState: { [loc]: { status: 'succeeded', taskId: null, queuedAt: createdAt + 200, startedAt, where: 'server', error: null, finishedAt: endedAt, durationMs: endedAt - startedAt } },
      summary: summary as unknown as Record<string, unknown>,
      snapshot: { [loc]: snapshot },
      live: live as unknown as Record<string, unknown>,
      abortReason: stopping?.reason ?? null,
      error: null,
      logs,
      durationSec,
      reqs: summary.reqs,
      rps: summary.rps,
      p95: summary.timings.duration.p95,
      failRate: summary.failRate,
      vusMax: summary.vusMax,
      startedAt: new Date(startedAt),
      finishedAt: new Date(finishedAt),
      heartbeatAt: new Date(finishedAt),
      createdAt: new Date(createdAt),
    })
    .returning();
  const run = row!;
  const keepHist = mode === 'breakpoint';
  for (let i = 0; i < sim.points.length; i += 250) {
    await ctx.db
      .insert(loadTestPoints)
      .values(sim.points.slice(i, i + 250).map((p) => ({ runId: run.id, location: loc, at: new Date(p.at), elapsed: p.el, data: pointData(p, keepHist) })));
  }
  let stored = run;
  if (r.breakpoint) {
    const bp = await breakingPoint(ctx, run.id, config, r.breakpoint, durationSec, stopping);
    [stored = run] = await ctx.db
      .update(loadTestRuns)
      .set({ breakpoint: bp as unknown as Record<string, unknown> })
      .where(eq(loadTestRuns.id, run.id))
      .returning();
  }
  await recordRunStarted(ctx, r.test, stored);
  await afterRunFinished(ctx, r.test, stored);
  return stored;
}

// ---------------------------------------------------------------- seeding

const COMMITS: Record<string, string> = {
  '2.14.2': '5b8e1f03c27d4a96b1e0f2d8c3a7e9b4d6f1a2c5',
  '2.14.3': 'a3f9c2e1d4b57a8e6c0f9b2d1e4a7c3f5b8d0e6a',
  '2.15.0': '7e1b04d9c6a2f8e3b5d1c7a9e0f4b2d8c6a3e1f7',
};

export async function seedLoadTests(o: LoadTestSeedInput): Promise<LoadTestSeedResult> {
  const { ctx, api, shopUrl, start } = o;
  const deployAt = o.deployAt ?? start - 3 * HOUR - 7 * MINUTE;
  const versionAt = (t: number) => (t < start - 4 * DAY ? '2.14.2' : t < deployAt ? '2.14.3' : '2.15.0');
  const grace: Person = { id: o.people.grace?.id || null, name: o.people.grace?.name || 'Grace Hopper' };
  const katherine: Person = { id: o.people.katherine?.id || null, name: o.people.katherine?.name || 'Katherine Johnson' };

  await api('POST', '/load-tests/allowlist', { host: '127.0.0.1', method: 'manual', note: 'The Acme demo shop (loopback)' });
  await api('POST', '/load-tests/allowlist', { host: 'staging.acme.example', method: 'dns', note: 'Staging: waiting for the DNS TXT record' }).catch(() => undefined);

  const [location] = await ctx.db.select({ name: locationsTable.name }).from(locationsTable).where(eq(locationsTable.id, ctx.config.locationId));
  const locationName = location?.name ?? ctx.config.locationId;
  const channelIds = o.channelId ? [o.channelId] : [];
  const testRow = async (id: string, createdAt: number): Promise<TestRow> => {
    const [row] = await ctx.db
      .update(loadTests)
      .set({ createdAt: new Date(createdAt), updatedAt: new Date(createdAt + 20 * MINUTE) })
      .where(eq(loadTests.id, id))
      .returning();
    return row!;
  };

  // 1. The checkout load test CI runs after every deploy.
  const checkout = await api<Json>('POST', '/load-tests', {
    name: 'Checkout API — peak traffic',
    description:
      'Black Friday peak: 60 shoppers browse, log in, add to cart and place an order. CI starts it through the API after every checkout deploy and fails the pipeline when a threshold fails.',
    tags: ['checkout', 'ci', 'team:payments'],
    kind: 'flow',
    serviceId: o.services.checkout,
    apmService: 'checkout',
    config: checkoutTest(shopUrl),
    secrets: { SHOP_API_KEY: 'shk_demo_4f7d1c9a2b6e0f35' },
    notify: { channelIds, on: 'failure', page: false },
  });
  const checkoutRow = await testRow(checkout.id, start - 6 * DAY);
  const runs: RunRow[] = [];
  const add = async (r: Omit<SeedRun, 'test'>, test: TestRow) => {
    const run = await storeRun(ctx, { ...r, test }, shopUrl, locationName);
    runs.push(run);
    return run;
  };
  const co = (version: string) => checkoutBehavior('co', version);
  await add({ startAt: start - 5 * DAY - 2 * HOUR, trigger: 'manual', by: grace, version: '2.14.2', commit: COMMITS['2.14.2'], behavior: co('2.14.2'), seed: 101 }, checkoutRow);
  const baseline = await add(
    { startAt: start - 3 * DAY - 5 * HOUR, trigger: 'api', byName: 'GitHub Actions', version: '2.14.3', commit: COMMITS['2.14.3'], note: 'Release gate for 2.14.3', behavior: co('2.14.3'), seed: 102 },
    checkoutRow,
  );
  await add({ startAt: start - DAY - 4 * HOUR, trigger: 'api', byName: 'GitHub Actions', version: '2.14.3', commit: COMMITS['2.14.3'], behavior: co('2.14.3'), seed: 103 }, checkoutRow);
  const gate = await add(
    {
      startAt: deployAt + 17 * MINUTE,
      trigger: 'api',
      byName: 'GitHub Actions',
      version: '2.15.0',
      commit: COMMITS['2.15.0'],
      note: 'Post-deploy gate for checkout 2.15.0',
      behavior: co('2.15.0'),
      seed: 104,
    },
    checkoutRow,
  );
  const bp = await add(
    {
      startAt: deployAt + 62 * MINUTE,
      trigger: 'manual',
      by: grace,
      version: '2.15.0',
      commit: COMMITS['2.15.0'],
      note: 'How far does 2.15.0 go before the order lock tips over?',
      breakpoint: { startRate: 5, stepRate: 5, stepDuration: 30, maxRate: 40, rampDuration: 5, maxVUs: 150 },
      behavior: co('2.15.0'),
      seed: 105,
    },
    checkoutRow,
  );
  await api('PATCH', `/load-tests/runs/${baseline.id}`, { baseline: true });

  // 2. A nightly smoke test that pages checkout's on-call when it fails.
  const nightly = await api<Json>('POST', '/load-tests', {
    name: 'Checkout smoke — nightly',
    description: 'Five shoppers for a minute, every night at 02:00 UTC. Pages the checkout on-call when it fails.',
    tags: ['checkout', 'nightly'],
    kind: 'flow',
    serviceId: o.services.checkout,
    apmService: 'checkout',
    config: nightlyTest(shopUrl),
    schedule: { enabled: true, cron: '0 2 * * *', timezone: 'UTC' },
    notify: { channelIds, on: 'failure', page: Boolean(o.services.checkout) },
  });
  const cutoff = start - 15 * MINUTE;
  const day = new Date(cutoff);
  let lastNight = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 2);
  if (lastNight > cutoff) lastNight -= DAY;
  const nights = [3, 2, 1, 0].map((k) => lastNight - k * DAY);
  const nightlyRow = await testRow(nightly.id, nights[0]! - 9 * HOUR);
  for (const [i, t] of nights.entries()) {
    const version = versionAt(t);
    await add({ startAt: t, trigger: 'schedule', version, commit: COMMITS[version], behavior: checkoutBehavior('smoke', version), seed: 201 + i }, nightlyRow);
  }

  // 3. A search spike someone stopped early.
  let searchId: string | null = null;
  try {
    const search = await api<Json>('POST', '/load-tests', {
      name: 'Search — spike',
      description: 'Ramps to 40 searchers in 20 seconds to see how the search cluster absorbs a marketing push.',
      tags: ['search'],
      kind: 'flow',
      serviceId: o.services.search ?? null,
      apmService: 'search',
      config: searchTest(shopUrl),
      notify: { channelIds: [], on: 'never', page: false },
    });
    searchId = search.id as string;
    const searchRow = await testRow(search.id, start - 2 * DAY - 3 * HOUR);
    await add(
      {
        startAt: start - DAY - HOUR,
        trigger: 'manual',
        by: katherine,
        note: 'Search p95 went past a second at 40 VUs: stopped before it hurt the shared cluster',
        stopAfter: { sec: 52, name: katherine.name! },
        behavior: searchBehavior,
        seed: 301,
      },
      searchRow,
    );
  } catch (err) {
    o.log?.(`load test demo: the search spike test was skipped (${errorMessage(err)})`);
  }

  // 4. The storefront k6 script from the old CI setup, imported unchanged. Scripts run only on
  // private locations until an owner allows them on this server (Load tests → Settings).
  let storefrontId: string | null = null;
  try {
    const storefront = await api<Json>('POST', '/load-tests', {
      name: 'Storefront — k6 script',
      description: 'The k6 script from the old CI setup, imported as is: five shoppers browse and search while buyers place two orders a second.',
      tags: ['k6', 'storefront'],
      kind: 'script',
      serviceId: o.services.checkout,
      apmService: 'checkout',
      config: { baseUrl: shopUrl, variables: {}, script: STOREFRONT_SCRIPT },
      notify: { channelIds: [], on: 'never', page: false },
    });
    storefrontId = storefront.id as string;
    await testRow(storefrontId, start - 9 * HOUR);
  } catch (err) {
    o.log?.(`load test demo: the k6 script test was skipped (${errorMessage(err)})`);
  }

  const bpResult = bp.breakpoint as { brokeAtRps?: number | null; maxSustainableRps?: number | null } | null;
  const placeOrder = (gate.summary as RunSummary | null)?.steps.find((s) => s.name === 'Place order');
  const p95 = placeOrder?.duration.p95;
  const testCount = 2 + (searchId ? 1 : 0) + (storefrontId ? 1 : 0);
  return {
    lines: [
      `Load tests:   ${testCount} tests against the shop with ${runs.length} runs: the CI gate failed checkout 2.15.0${p95 ? ` (Place order p95 ${Math.round(p95)} ms)` : ''}`,
      `              and a breakpoint search found it breaks at ${bpResult?.brokeAtRps ?? '?'} iterations/s (/load-tests)`,
    ],
    tests: { checkout: checkout.id as string, nightly: nightly.id as string, search: searchId, storefront: storefrontId },
    runs: runs.length,
  };
}

export const seed: DemoSeed = async (kit) => {
  const { story } = kit;
  const result = await seedLoadTests({
    ctx: kit.ctx,
    api: kit.api,
    shopUrl: kit.shopUrl,
    start: kit.start,
    services: { checkout: story.services.checkout, search: story.services.search },
    channelId: story.opsChannelId,
    people: { grace: story.people.grace, katherine: story.people.katherine },
    log: kit.log,
  });
  return { lines: result.lines };
};
