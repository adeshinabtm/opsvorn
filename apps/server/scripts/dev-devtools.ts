/**
 * Devtools dev server: boots Opsvorn in memory on PORT (default 3998) and fills it with two months of
 * source-control, CI, deployment and feature-flag history for a small online shop. Everything arrives as
 * signed webhooks through the real provider adapters (GitHub, GitLab, CircleCI, Argo CD, LaunchDarkly,
 * Unleash, Flagsmith) plus JUnit uploads. The payments end-to-end job runs on Jenkins, whose OpenTelemetry
 * plugin exports each build as a trace: those runs are read from the spans. History is replayed
 * in-process; afterwards the script keeps opening pull requests and flipping flags in real time over HTTP
 * so /delivery and /ci stay alive.
 *
 * Scripted stories (times are UTC):
 *  - shop-frontend: a price-formatting change breaks main (JPY rounding); a follow-up PR fixes it.
 *  - payments: a Helm upgrade times out and priya re-runs the deploy 35 minutes later.
 *  - checkout: an Argo CD sync fails on a namespace quota; a second PR lowers the memory request.
 *  - shop-frontend: a new home carousel behind a Flagsmith flag is turned off, then rolled back.
 *  - search: the release train ships BM25F ranking and a hotfix follows the same morning.
 *  - worker: a GitLab deploy exceeds its progress deadline and is retried.
 *  - checkout (right now): a Redis coupon cache ships, its LaunchDarkly flag is turned on and the
 *    error-rate alert fires.
 *
 * Usage: cd apps/server && PORT=3998 pnpm exec tsx scripts/dev-devtools.ts
 * DEVTOOLS_CI_DAYS (default 30) limits how many days of CI history are replayed.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { finalizeCiRuns } from '../src/telemetry/devtools/ci';
import { checkDeploymentAlerts } from '../src/telemetry/devtools/deployments';
import { findByToken, type IntegrationRow } from '../src/telemetry/devtools/integrations';
import { scanOtelCi } from '../src/telemetry/devtools/otel-ci';
import { adapterFor } from '../src/telemetry/devtools/providers';
import { processWebhook } from '../src/telemetry/devtools/webhooks';
import { DAY, HOUR, MINUTE, Random, seeded } from './demo-shop';

type Json = Record<string, any>;

const port = Number(process.env.PORT ?? 3998);
const PASSWORD = 'opsvorn-dev-pass';
const SECOND = 1000;
const t0 = performance.now();
const elapsed = (): string => ((performance.now() - t0) / 1000).toFixed(1);
const log = (msg: string): void => console.log(`[dev-devtools ${elapsed()}s] ${msg}`);

let mode: 'replay' | 'live' = 'replay';

// Pager sink: every on-call user gets a webhook contact method pointing here.
const pages: { at: number; who: string; title: string }[] = [];
const hookServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    let title = '(no title)';
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json;
      title = body.incident?.title ?? body.alert?.summary ?? body.title ?? body.summary ?? body.message ?? title;
    } catch {
      // not JSON
    }
    const who = (req.url ?? '').split('/').filter(Boolean).pop() ?? '?';
    pages.push({ at: Date.now(), who, title });
    log(`page → ${who}: ${title}`);
    res.writeHead(204).end();
  });
});
await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
const hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/page`;

const opsvorn = await createOpsvorn({
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host: '127.0.0.1',
  baseUrl: `http://localhost:${port}`,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
}).catch((err: unknown) => {
  log(`failed to start: ${errorMessage(err)}`);
  hookServer.close();
  process.exit(1);
});
const { app, ctx } = opsvorn;

// ---------------------------------------------------------------------------------------------
// Utilities

const now0 = Date.now();
const rng = new Random(seeded(0xde5));
const dayStart = (t: number): number => t - (t % DAY);
const isWeekend = (t: number): boolean => {
  const d = new Date(t).getUTCDay();
  return d === 0 || d === 6;
};
const hm = (day: number, h: number, m = 0): number => day + h * HOUR + m * MINUTE;

/** Moves a timestamp into working hours (08:00–18:00 UTC on weekdays). */
function workTime(t: number): number {
  if (mode === 'live') return t;
  let x = t;
  for (let i = 0; i < 8; i++) {
    const h = new Date(x).getUTCHours();
    if (isWeekend(x) || h >= 18) {
      x = hm(dayStart(x) + DAY, 8) + rng.int(0, 90) * MINUTE;
      continue;
    }
    if (h < 8) {
      x = hm(dayStart(x), 8) + rng.int(0, 60) * MINUTE;
      continue;
    }
    break;
  }
  return x;
}
function prevWeekday(day: number): number {
  let d = day - DAY;
  while (isWeekend(d)) d -= DAY;
  return d;
}
/** Start of the n-th weekday before today. */
function weekday(n: number): number {
  let d = dayStart(now0);
  for (let i = 0; i < n; i++) d = prevWeekday(d);
  return d;
}
const histFrom = dayStart(now0) - 60 * DAY;
const ciFrom = now0 - Number(process.env.DEVTOOLS_CI_DAYS ?? 30) * DAY;

const iso = (t: number): string => new Date(t).toISOString();
const isoS = (t: number): string => new Date(Math.floor(t / SECOND) * SECOND).toISOString().replace('.000Z', 'Z');
const glTime = (t: number): string => isoS(t).replace('T', ' ').replace('Z', ' UTC');
function uuid(): string {
  const h = rng.hex(32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[rng.int(0, 3)]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const newSha = (): string => rng.hex(40);
let idSeq = 0;
const nextId = (base: number): number => Math.round(base) + ++idSeq * 13 + rng.int(0, 9);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
const firstLine = (s: string): string => s.split('\n')[0];
function shuffled<T>(xs: T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
const xmlEscape = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ZERO_SHA = '0'.repeat(40);

// ---------------------------------------------------------------------------------------------
// Agenda: a min-heap of timed tasks. History is replayed by draining it up to "now"; live mode
// drains it once a second.

interface Task {
  at: number;
  seq: number;
  run: () => Promise<void> | void;
}
const heap: Task[] = [];
let taskSeq = 0;
/** Time of the task being run: work it schedules never lands in its past. */
let simNow = -Infinity;
const before = (a: Task, b: Task): boolean => a.at < b.at || (a.at === b.at && a.seq < b.seq);
function schedule(at: number, run: () => Promise<void> | void): void {
  heap.push({ at: Math.max(at, simNow), seq: ++taskSeq, run });
  let i = heap.length - 1;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (!before(heap[i], heap[p])) break;
    [heap[i], heap[p]] = [heap[p], heap[i]];
    i = p;
  }
}
function pop(): Task | undefined {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0 && last) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < heap.length && before(heap[l], heap[m])) m = l;
      if (r < heap.length && before(heap[r], heap[m])) m = r;
      if (m === i) break;
      [heap[i], heap[m]] = [heap[m], heap[i]];
      i = m;
    }
  }
  return top;
}
const atTime = (t: number, fn: (t: number) => Promise<void> | void): void => schedule(t, () => fn(t));

const problems: string[] = [];
function problem(msg: string): void {
  if (problems.length < 500) problems.push(msg);
  if (mode === 'live') log(`problem: ${msg}`);
}
const tally = new Map<string, number>();
const bump = (k: string): void => {
  tally.set(k, (tally.get(k) ?? 0) + 1);
};
const ignored = new Map<string, number>();

let drained = 0;
async function drain(limit: number): Promise<number> {
  let n = 0;
  while (heap.length > 0 && heap[0].at <= limit) {
    const task = pop()!;
    simNow = task.at;
    try {
      await task.run();
    } catch (err) {
      problem(`task at ${iso(task.at)}: ${errorMessage(err)}`);
    }
    simNow = -Infinity;
    n++;
    drained++;
    if (mode === 'replay' && drained % 2000 === 0) log(`replayed ${drained} tasks (simulated time ${iso(task.at)})`);
  }
  return n;
}

// ---------------------------------------------------------------------------------------------
// Delivery: signed webhooks through the provider adapters, JUnit uploads through the intake route.

type Provider = 'github' | 'gitlab' | 'circleci' | 'argocd' | 'launchdarkly' | 'unleash' | 'flagsmith';
interface Hook {
  row: IntegrationRow;
  secret: string | null;
  url: string;
  webhookUrl: string;
}
const hooks = new Map<Provider, Hook>();

interface HookOpts {
  /** CI traffic: only replayed for the last DEVTOOLS_CI_DAYS days. */
  ci?: boolean;
  /** Intermediate states (queued, in progress) that are only worth sending in live mode. */
  liveOnly?: boolean;
  deliveryId?: string;
}
/** Schedules a webhook; the payload is built when it is sent so it reflects the state at that time. */
function hook(provider: Provider, event: string, t: number, build: () => Json, opts: HookOpts = {}): void {
  schedule(t, () => {
    if (mode === 'replay' && (opts.liveOnly || (opts.ci && t < ciFrom))) return;
    return deliver(provider, event, t, JSON.stringify(build()), opts.deliveryId ?? uuid());
  });
}

async function deliver(provider: Provider, event: string, t: number, json: string, deliveryId: string): Promise<void> {
  const h = hooks.get(provider);
  if (!h) {
    problem(`no ${provider} integration`);
    return;
  }
  const body = Buffer.from(json);
  const signed = adapterFor(provider)!.sign(body, h.secret, {
    event,
    deliveryId,
    now: mode === 'live' ? Date.now() : t,
  });
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  for (const [k, v] of Object.entries(signed)) headers[k.toLowerCase()] = v;
  if (mode === 'replay') {
    const res = await processWebhook(ctx, h.row, { headers, body, now: t });
    bump(`${provider} ${res.outcome}`);
    if (res.outcome === 'ignored') {
      const k = `${provider} ${event}: ${res.reason ?? '?'}`;
      ignored.set(k, (ignored.get(k) ?? 0) + 1);
    } else if (res.outcome !== 'accepted' && res.outcome !== 'duplicate') {
      problem(`${provider} ${event} ${res.outcome}: ${res.reason ?? ''}`);
    }
    return;
  }
  const res = await fetch(h.url, { method: 'POST', headers, body: json });
  bump(`${provider} HTTP ${res.status}`);
  if (res.status === 429) {
    await res.arrayBuffer();
    schedule(Date.now() + 30 * SECOND, () => deliver(provider, event, Date.now(), json, deliveryId));
    return;
  }
  if (res.status >= 400) problem(`${provider} ${event} → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  else await res.arrayBuffer();
}

let ingestToken = '';
type JunitQuery = {
  repository_url: string;
  service: string;
  branch: string;
  sha: string;
  pipeline: string;
  run_id: string;
  job: string;
};
function junit(q: JunitQuery, t: number, build: () => string): void {
  schedule(t, async () => {
    if (mode === 'replay' && t < ciFrom) return;
    const path = `/intake/v1/ci/junit?${new URLSearchParams(q)}`;
    const headers = { 'x-opsvorn-key': ingestToken, 'content-type': 'application/xml' };
    const xml = build();
    let status: number;
    let text: string;
    if (mode === 'replay') {
      const res = await app.inject({ method: 'POST', url: path, headers, payload: xml });
      status = res.statusCode;
      text = res.body;
    } else {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers, body: xml });
      status = res.status;
      text = await res.text();
    }
    if (status === 202) bump('junit accepted');
    else {
      bump(`junit HTTP ${status}`);
      problem(`junit ${q.service}/${q.job} → HTTP ${status}: ${text.slice(0, 200)}`);
    }
  });
}

function junitXml(name: string, tests: TestResult[]): string {
  const suites = new Map<string, TestResult[]>();
  for (const r of tests) {
    const list = suites.get(r.def.suite) ?? [];
    list.push(r);
    suites.set(r.def.suite, list);
  }
  const secs = (rs: TestResult[]): string => (rs.reduce((sum, r) => sum + r.took, 0) / SECOND).toFixed(3);
  const failures = (rs: TestResult[]): number => rs.filter((r) => r.failed).length;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites name="${xmlEscape(name)}" tests="${tests.length}" failures="${failures(tests)}" errors="0" time="${secs(tests)}">`,
  ];
  for (const [suiteName, rs] of suites) {
    lines.push(
      `  <testsuite name="${xmlEscape(suiteName)}" file="${xmlEscape(rs[0].def.file)}" tests="${rs.length}" failures="${failures(rs)}" errors="0" skipped="0" time="${secs(rs)}">`,
    );
    for (const r of rs) {
      const attrs = `classname="${xmlEscape(suiteName)}" name="${xmlEscape(r.def.name)}" file="${xmlEscape(r.def.file)}" time="${(r.took / SECOND).toFixed(3)}"`;
      if (!r.failed) {
        lines.push(`    <testcase ${attrs}/>`);
        continue;
      }
      lines.push(`    <testcase ${attrs}>`);
      lines.push(
        `      <failure message="${xmlEscape(firstLine(r.message))}" type="${xmlEscape(r.type)}">${xmlEscape(r.message)}</failure>`,
      );
      lines.push('    </testcase>');
    }
    lines.push('  </testsuite>');
  }
  lines.push('</testsuites>');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------
// People

interface Person {
  key: string;
  name: string;
  login: string;
  email: string;
  id: number;
  bot: boolean;
}
const human = (key: string, name: string, login: string, id: number, email = `${key}@example.com`): Person => ({
  key,
  name,
  login,
  email,
  id,
  bot: false,
});
const botUser = (login: string, id: number): Person => ({
  key: login,
  name: login,
  login,
  email: `${id}+${login}@users.noreply.github.com`,
  id,
  bot: true,
});
const P: Record<string, Person> = {
  dana: human('dana', 'Dana Whitfield', 'dana-whitfield', 5810233, 'dev@example.com'),
  priya: human('priya', 'Priya Raman', 'priyaraman', 6120457),
  marcus: human('marcus', 'Marcus Lee', 'marcuslee', 4471902),
  elena: human('elena', 'Elena Park', 'elena-park', 7302118),
  tom: human('tom', 'Tom Becker', 'tbecker', 3920761),
  jonas: human('jonas', 'Jonas Weber', 'jweber', 8015530),
  sofia: human('sofia', 'Sofia Alvarez', 'sofia-alvarez', 9124407),
  kenji: human('kenji', 'Kenji Sato', 'ksato', 2287315),
  amara: human('amara', 'Amara Okafor', 'amara-o', 10422876),
  lukas: human('lukas', 'Lukas Novak', 'lnovak', 6634109),
};
const ACTIONS_BOT = botUser('github-actions[bot]', 41898282);
const TRAIN_BOT = botUser('acme-release-train[bot]', 151004223);
const RENOVATE = botUser('renovate[bot]', 29139614);

function ghUser(p: Person): Json {
  return {
    login: p.login,
    id: p.id,
    node_id: `${p.bot ? 'BOT' : 'U'}_kgDO${p.id.toString(36).toUpperCase()}`,
    avatar_url: `https://avatars.githubusercontent.com/${p.bot ? 'in' : 'u'}/${p.id}?v=4`,
    html_url: p.bot ? `https://github.com/apps/${p.login.replace('[bot]', '')}` : `https://github.com/${p.login}`,
    type: p.bot ? 'Bot' : 'User',
    site_admin: false,
  };
}
const gravatar = (email: string): string =>
  `https://www.gravatar.com/avatar/${createHash('md5').update(email).digest('hex')}?s=80&d=identicon`;
const glUser = (p: Person): Json => ({
  id: p.id,
  name: p.name,
  username: p.login,
  avatar_url: gravatar(p.email),
  email: '[REDACTED]',
});
const ORG: Json = {
  login: 'acme',
  id: 88120455,
  node_id: 'O_kgDOBUCJhw',
  url: 'https://api.github.com/orgs/acme',
  avatar_url: 'https://avatars.githubusercontent.com/u/88120455?v=4',
  description: 'Acme online shop',
};
const ORG_OWNER: Json = {
  login: 'acme',
  id: 88120455,
  node_id: 'O_kgDOBUCJhw',
  avatar_url: 'https://avatars.githubusercontent.com/u/88120455?v=4',
  html_url: 'https://github.com/acme',
  type: 'Organization',
  site_admin: false,
};

// ---------------------------------------------------------------------------------------------
// Test suites

type Format = 'jest' | 'playwright' | 'junit' | 'go' | 'pytest' | 'rspec';
interface TestDef {
  suite: string;
  name: string;
  file: string;
  ms: number;
  flaky?: number;
  flakyMsg?: string;
  flakyType?: string;
  breakMsg?: string;
}
interface TestResult {
  def: TestDef;
  took: number;
  failed: boolean;
  message: string;
  type: string;
}
function suite(
  name: string,
  file: string,
  cases: [string, number][],
  extra: Record<string, Partial<TestDef>> = {},
): TestDef[] {
  return cases.map(([n, ms]) => ({ suite: name, name: n, file, ms, ...extra[n] }));
}
const GENERIC_FAILURE: Record<Format, { type: string; message: string }> = {
  jest: {
    type: 'Error',
    message:
      'expect(received).toEqual(expected) // deep equality\n\n- Expected  - 1\n+ Received  + 1\n\n  Object {\n-   "status": "ok",\n+   "status": "error",\n  }',
  },
  playwright: {
    type: 'Error',
    message:
      "Error: expect(locator).toBeVisible() failed\n\nLocator: getByTestId('order-confirmation')\nExpected: visible\nReceived: <element(s) not found>\nTimeout: 5000ms",
  },
  junit: { type: 'org.opentest4j.AssertionFailedError', message: 'expected: <200> but was: <409>' },
  go: { type: 'FAIL', message: 'unexpected status: got 500, want 200' },
  pytest: { type: 'AssertionError', message: 'assert 3 == 4' },
  rspec: {
    type: 'RSpec::Expectations::ExpectationNotMetError',
    message: 'expected: 1\n     got: 0\n\n(compared using ==)',
  },
};

const JEST: TestDef[] = [
  ...suite(
    'formatPrice',
    'src/lib/formatPrice.test.ts',
    [
      ['formats USD with two decimals', 12],
      ['rounds JPY to whole yen', 9],
      ['uses a narrow no-break space for de-CH', 7],
      ['falls back to the store currency', 5],
    ],
    {
      'rounds JPY to whole yen': {
        breakMsg: 'expect(received).toBe(expected) // Object.is equality\n\nExpected: "¥1,235"\nReceived: "¥1,234.56"',
      },
    },
  ),
  ...suite('CartDrawer', 'src/components/CartDrawer.test.tsx', [
    ['renders an empty state', 64],
    ['updates quantities optimistically', 118],
    ['removes an item and shows an undo toast', 142],
    ['shows the free shipping progress bar', 77],
  ]),
  ...suite('useSearchSuggestions', 'src/hooks/useSearchSuggestions.test.ts', [
    ['debounces keystrokes', 310],
    ['cancels stale requests', 95],
    ['returns no suggestions for an empty query', 22],
  ]),
  ...suite('ProductCard', 'src/components/ProductCard.test.tsx', [
    ['shows the sale price', 41],
    ['links to the product page', 36],
    ['marks sold-out products', 28],
  ]),
  ...suite('checkoutClient', 'src/api/checkoutClient.test.ts', [
    ['retries idempotent requests', 205],
    ['sends the idempotency key', 31],
    ['maps 409 to a CartChangedError', 19],
  ]),
  ...suite('routes', 'src/routes.test.ts', [
    ['resolves product slugs', 14],
    ['redirects legacy category URLs', 11],
    ['renders the not-found page for unknown routes', 9],
  ]),
  ...suite('analytics', 'src/lib/analytics.test.ts', [
    ['batches events', 54],
    ['drops events without consent', 13],
    ['flushes on page hide', 26],
  ]),
];
const pw = (name: string, cases: [string, number][], extra: Record<string, Partial<TestDef>> = {}): TestDef[] =>
  suite(`${name}.spec.ts`, `e2e/${name}.spec.ts`, cases, extra);
const PLAYWRIGHT: TestDef[] = [
  ...pw('home', [
    ['shows the hero banner', 3400],
    ['lists featured products', 5200],
  ]),
  ...pw('search', [
    ['finds products by name', 4100],
    ['filters results by size', 6300],
  ]),
  ...pw(
    'cart',
    [
      ['adds an item to the cart', 7800],
      ['updates the quantity in the cart drawer', 5600],
      ['applies a coupon code', 6900],
    ],
    {
      'adds an item to the cart': {
        flaky: 0.08,
        flakyType: 'TimeoutError',
        flakyMsg:
          "TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Add to cart' })\n  -   locator resolved to <button disabled class=\"add-to-cart\">Add to cart</button>\n  - element is not enabled - waiting...",
      },
    },
  ),
  ...pw('checkout', [
    ['completes a guest checkout', 14800],
    ['shows an error for a declined card', 9700],
  ]),
];
const jt = (
  cls: string,
  cases: [string, number][],
  extra: Record<string, Partial<TestDef>> = {},
  dir = 'test',
): TestDef[] => suite(`com.acme.checkout.${cls}`, `src/${dir}/java/com/acme/checkout/${cls}.java`, cases, extra);
const CHECKOUT_UNIT: TestDef[] = [
  ...jt('CartServiceTest', [
    ['mergesGuestCartIntoUserCart', 210],
    ['recalculatesTotalsAfterQuantityChange', 340],
    ['rejectsNegativeQuantities', 45],
    ['removesExpiredItems', 120],
  ]),
  ...jt('CouponServiceTest', [
    ['appliesPercentageCoupon', 95],
    ['rejectsExpiredCoupon', 40],
    ['looksUpCouponsByCode', 160],
  ]),
  ...jt('TaxCalculatorTest', [
    ['usesDestinationRateForEuOrders', 30],
    ['roundsHalfEven', 25],
    ['exemptsGiftCards', 12],
  ]),
  ...jt('OrderSubmissionTest', [
    ['submitsOrderWithIdempotencyKey', 620],
    ['returnsConflictWhenCartChanged', 1450],
    ['publishesOrderPlacedEvent', 180],
  ]),
  ...jt('ReservationTest', [
    ['reservesStockOnCheckoutStart', 260],
    ['releasesStockOnTimeout', 230],
    ['handlesConcurrentReservations', 1100],
    ['rejectsReservationForUnknownSku', 75],
  ]),
];
const CHECKOUT_IT: TestDef[] = [
  ...jt(
    'CheckoutFlowIT',
    [
      ['placesOrderEndToEnd', 48000],
      ['appliesCouponToDiscountedCart', 39000],
      ['handlesPaymentDecline', 31000],
    ],
    {
      appliesCouponToDiscountedCart: {
        flaky: 0.18,
        flakyType: 'org.awaitility.core.ConditionTimeoutException',
        flakyMsg:
          'org.awaitility.core.ConditionTimeoutException: Condition with com.acme.checkout.CheckoutFlowIT was not fulfilled within 30 seconds.',
      },
    },
    'integrationTest',
  ),
  ...jt(
    'InventoryIT',
    [
      ['reservesAndReleasesStock', 27000],
      ['syncsStockFromWarehouse', 36000],
    ],
    {},
    'integrationTest',
  ),
  ...jt(
    'OrderEventsIT',
    [
      ['publishesOrderPlacedThroughOutbox', 22000],
      ['retriesFailedPublishes', 25000],
    ],
    {},
    'integrationTest',
  ),
];
const goPkg = (pkg: string, cases: [string, number][], extra: Record<string, Partial<TestDef>> = {}): TestDef[] =>
  suite(`github.com/acme/payments/${pkg}`, `${pkg}/${pkg}_test.go`, cases, extra);
const GO: TestDef[] = [
  ...goPkg('stripe', [
    ['TestCreatePaymentIntent', 120],
    ['TestCaptureAuthorizedCharge', 95],
    ['TestRefundPartialAmount', 140],
    ['TestParseWebhookSignature', 8],
  ]),
  ...goPkg('paypal', [
    ['TestCreateOrder', 180],
    ['TestCaptureOrder', 75],
    ['TestHandleInstrumentDeclined', 60],
  ]),
  ...goPkg(
    'threeds',
    [
      ['TestFrictionlessFlow', 210],
      ['TestChallengeTimeout', 2050],
      ['TestChallengeSuccess', 330],
    ],
    {
      TestChallengeTimeout: {
        flaky: 0.05,
        flakyType: 'FAIL',
        flakyMsg: 'threeds_test.go:88: context deadline exceeded while waiting for ACS callback',
      },
    },
  ),
  ...goPkg('retry', [
    ['TestBackoffIsExponential', 4],
    ['TestRetriesSoftDeclines', 22],
    ['TestDoesNotRetryHardDeclines', 6],
  ]),
  ...goPkg('api', [
    ['TestChargeEndpoint', 48],
    ['TestRefundEndpoint', 66],
    ['TestRejectsMissingIdempotencyKey', 3],
    ['TestHealthz', 5],
  ]),
];
const py = (mod: string, cases: [string, number][], extra: Record<string, Partial<TestDef>> = {}): TestDef[] =>
  suite(`tests.${mod}`, `tests/${mod}.py`, cases, extra);
const PYTEST: TestDef[] = [
  ...py('test_ranking', [
    ['test_title_matches_rank_first', 840],
    ['test_in_stock_boost', 310],
    ['test_bm25f_field_weights', 520],
    ['test_synonyms_expand_query', 280],
  ]),
  ...py('test_analyzer', [
    ['test_lowercases_tokens', 12],
    ['test_splits_german_compounds', 18],
    ['test_strips_accents', 9],
  ]),
  ...py(
    'test_indexer',
    [
      ['test_bulk_index_batches', 2300],
      ['test_reindex_is_atomic', 4100],
      ['test_deletes_discontinued_products', 950],
    ],
    {
      test_reindex_is_atomic: {
        flaky: 0.06,
        flakyType: 'AssertionError',
        flakyMsg: "AssertionError: assert 'products-v41' == 'products-v42'",
      },
    },
  ),
  ...py('test_api', [
    ['test_search_endpoint', 430],
    ['test_autocomplete_endpoint', 380],
    ['test_facets', 210],
    ['test_rejects_empty_query', 25],
    ['test_pagination', 1200],
  ]),
];
const RSPEC: TestDef[] = [
  ...suite('OrderConfirmationJob', 'spec/jobs/order_confirmation_job_spec.rb', [
    ['sends one email per order', 180],
    ['skips cancelled orders', 40],
  ]),
  ...suite('WebhookDeliveryJob', 'spec/jobs/webhook_delivery_job_spec.rb', [
    ['signs the payload', 25],
    ['retries with exponential backoff', 95],
    ['gives up after 8 attempts', 60],
  ]),
  ...suite('SalesExportJob', 'spec/jobs/sales_export_job_spec.rb', [
    ['streams rows to S3', 1400],
    ['includes refunds in the export', 620],
  ]),
  ...suite('InvoiceRenderer', 'spec/services/invoice_renderer_spec.rb', [
    ['renders the customer locale', 850],
    ['includes the VAT breakdown', 430],
  ]),
  ...suite('SessionPurgeJob', 'spec/jobs/session_purge_job_spec.rb', [
    ['deletes expired sessions', 120],
    ['keeps active sessions', 85],
  ]),
];

// ---------------------------------------------------------------------------------------------
// Pipelines

interface JobDef {
  name: string;
  secs: number;
  command: string;
  needs?: string[];
  mainOnly?: boolean;
  deploy?: boolean;
  tests?: TestDef[];
  format?: Format;
  stage?: string;
  runner?: () => string;
}
const FRONTEND_JOBS: JobDef[] = [
  { name: 'lint', secs: 55, command: 'npm run lint' },
  { name: 'typecheck', secs: 75, command: 'npm run typecheck' },
  { name: 'unit-tests', secs: 150, command: 'npx jest --ci', tests: JEST, format: 'jest' },
  { name: 'build', secs: 190, command: 'npm run build', needs: ['lint', 'typecheck', 'unit-tests'] },
  { name: 'e2e', secs: 460, command: 'npx playwright test', needs: ['build'], tests: PLAYWRIGHT, format: 'playwright' },
  { name: 'deploy', secs: 120, command: 'Deploy to production', needs: ['e2e'], mainOnly: true, deploy: true },
];
const CHECKOUT_JOBS: JobDef[] = [
  { name: 'build', secs: 200, command: './gradlew assemble' },
  { name: 'unit-tests', secs: 180, command: './gradlew test', needs: ['build'], tests: CHECKOUT_UNIT, format: 'junit' },
  {
    name: 'integration-tests',
    secs: 840,
    command: './gradlew integrationTest',
    needs: ['build'],
    tests: CHECKOUT_IT,
    format: 'junit',
    runner: () => `ci-runner-large-${rng.int(1, 4)}`,
  },
  {
    name: 'docker-image',
    secs: 150,
    command: 'docker buildx build --push -t ghcr.io/acme/checkout .',
    needs: ['unit-tests', 'integration-tests'],
    mainOnly: true,
  },
];
const PAYMENTS_JOBS: JobDef[] = [
  { name: 'build', secs: 95, command: 'go build ./...' },
  {
    name: 'test',
    secs: 150,
    command: 'gotestsum --junitfile report.xml -- -race ./...',
    needs: ['build'],
    tests: GO,
    format: 'go',
  },
  {
    name: 'deploy-production',
    secs: 110,
    command: 'helm upgrade --install payments ./chart --atomic --timeout 5m',
    needs: ['test'],
    mainOnly: true,
    deploy: true,
  },
];
const SEARCH_JOBS: JobDef[] = [
  { name: 'lint', secs: 35, command: 'ruff check .' },
  { name: 'pytest', secs: 210, command: 'pytest --junitxml=report.xml', tests: PYTEST, format: 'pytest' },
  {
    name: 'build-image',
    secs: 170,
    command: 'docker build -t ghcr.io/acme/search .',
    needs: ['lint', 'pytest'],
    mainOnly: true,
  },
];
const WORKER_JOBS: JobDef[] = [
  { name: 'bundle-install', secs: 85, command: 'bundle install --jobs 4', stage: 'install' },
  {
    name: 'rspec',
    secs: 300,
    command: 'bundle exec rspec --format RspecJunitFormatter --out rspec.xml',
    stage: 'test',
    needs: ['bundle-install'],
    tests: RSPEC,
    format: 'rspec',
  },
  { name: 'rubocop', secs: 60, command: 'bundle exec rubocop', stage: 'test', needs: ['bundle-install'] },
  {
    name: 'deploy-production',
    secs: 150,
    command: 'kubectl apply -k deploy/production',
    stage: 'deploy',
    needs: ['rspec', 'rubocop'],
    mainOnly: true,
    deploy: true,
  },
];

// ---------------------------------------------------------------------------------------------
// Repositories

type CiKind = 'actions' | 'circleci' | 'gitlab';
interface RepoSpec {
  name: string;
  kind: CiKind;
  team: Person[];
  prsPerDay: number;
  nextPr: number;
  version: string | null;
  runNumber: number;
  jobs: JobDef[];
  lang: string;
  description: string;
  displayName: string;
  ownerTeam: string;
  tier: string;
  titles: string[];
  subjects: string[];
  deps: string[];
}
interface Repo extends RepoSpec {
  url: string;
  id: number;
  workflow: string;
  workflowId: number;
  semver: number[] | null;
  jobNumber: number;
  head: string;
  deployed: { version: string; sha: string }[];
  lastDeployedSha: string | null;
  quiet: [number, number][];
  titleQueue: string[];
  broken: string | null;
}
function mkRepo(s: RepoSpec): Repo {
  return {
    ...s,
    url: s.kind === 'gitlab' ? `https://gitlab.com/acme/${s.name}` : `https://github.com/acme/${s.name}`,
    id: s.kind === 'gitlab' ? rng.int(41_000_000, 41_999_999) : rng.int(610_000_000, 690_000_000),
    workflow: s.kind === 'actions' ? 'CI' : s.kind === 'circleci' ? 'build-and-test' : '.gitlab-ci.yml',
    workflowId: rng.int(70_000_000, 79_999_999),
    semver: s.version ? s.version.split('.').map(Number) : null,
    jobNumber: rng.int(30_000, 60_000),
    head: newSha(),
    deployed: [],
    lastDeployedSha: null,
    quiet: [],
    titleQueue: [],
    broken: null,
  };
}
const LANG_NAME: Record<string, string> = {
  typescript: 'TypeScript',
  java: 'Java',
  go: 'Go',
  python: 'Python',
  ruby: 'Ruby',
};

const FE = mkRepo({
  name: 'shop-frontend',
  kind: 'actions',
  team: [P.elena, P.tom, P.sofia, P.kenji],
  prsPerDay: 5,
  nextPr: 1840,
  version: '3.14.0',
  runNumber: 8412,
  jobs: FRONTEND_JOBS,
  lang: 'typescript',
  description: 'Customer-facing storefront (Next.js)',
  displayName: 'Shop frontend',
  ownerTeam: 'storefront',
  tier: '1',
  titles: [
    'Add size guide modal to product pages',
    'Lazy-load product images below the fold',
    'Show estimated delivery dates in the cart',
    'Prefetch category pages on hover',
    'Move the checkout button above the fold on mobile',
    'Add wishlist button to product cards',
    'Fix focus trap in the cart drawer',
    'Show stock levels for low-inventory items',
    'Persist the cart across sessions',
    'Add Apple Pay to the cart drawer',
    'Fix hydration warning on the search page',
    'Track add-to-cart clicks in analytics',
    'Improve LCP of the home page hero',
    'Add breadcrumbs to category pages',
    'Localize the footer for de-DE and fr-FR',
  ],
  subjects: [
    'the cart drawer',
    'product cards',
    'the search box',
    'the checkout client',
    'price formatting',
    'the header navigation',
    'image loading',
    'the analytics batcher',
    'route prefetching',
    'the product gallery',
    'the size picker',
    'the footer',
  ],
  deps: ['react', 'next', '@tanstack/react-query', 'zod', 'typescript', 'eslint', '@playwright/test', 'jest', 'tailwindcss', 'date-fns'],
});
const CHECKOUT = mkRepo({
  name: 'checkout',
  kind: 'circleci',
  team: [P.marcus, P.priya, P.amara],
  prsPerDay: 3.5,
  nextPr: 912,
  version: '1.42.0',
  runNumber: 5120,
  jobs: CHECKOUT_JOBS,
  lang: 'java',
  description: 'Cart, coupons and order submission (Spring Boot)',
  displayName: 'Checkout',
  ownerTeam: 'payments',
  tier: '1',
  titles: [
    'Validate coupon codes case-insensitively',
    'Return 409 when the cart changed during checkout',
    'Add idempotency keys to order submission',
    'Reserve stock when checkout starts',
    'Release reservations after 15 minutes',
    'Support gift cards in split payments',
    'Expose cart totals in the order API',
    'Add metrics for coupon lookups',
    'Retry order events through the outbox',
    'Speed up tax calculation for EU orders',
    'Log the payment provider on declined orders',
    'Handle duplicate order submissions',
  ],
  subjects: [
    'coupon validation',
    'the cart service',
    'tax calculation',
    'order submission',
    'stock reservations',
    'the outbox publisher',
    'the order API',
    'gift card handling',
    'the checkout controller',
    'price rounding',
  ],
  deps: [
    'org.springframework.boot:spring-boot-starter-web',
    'io.lettuce:lettuce-core',
    'org.postgresql:postgresql',
    'com.fasterxml.jackson.core:jackson-databind',
    'org.testcontainers:testcontainers',
    'io.micrometer:micrometer-core',
    'org.flywaydb:flyway-core',
  ],
});
const PAYMENTS = mkRepo({
  name: 'payments',
  kind: 'actions',
  team: [P.priya, P.marcus, P.lukas],
  prsPerDay: 2.5,
  nextPr: 655,
  version: null,
  runNumber: 12840,
  jobs: PAYMENTS_JOBS,
  lang: 'go',
  description: 'Card, PayPal and 3-D Secure payments (Go)',
  displayName: 'Payments',
  ownerTeam: 'payments',
  tier: '1',
  titles: [
    'Add PayPal order capture retries',
    'Map Stripe decline codes to customer messages',
    'Support partial refunds',
    'Rotate webhook signing secrets without downtime',
    'Add metrics for the 3-D Secure frictionless flow',
    'Time out ACS callbacks after 10s',
    'Store payment method fingerprints',
    'Reject charges without an idempotency key',
    'Emit refund events to the ledger',
    'Add Klarna as a payment method',
    'Cache exchange rates for 5 minutes',
  ],
  subjects: [
    'the Stripe client',
    'PayPal capture',
    'refund handling',
    'the 3DS flow',
    'webhook verification',
    'the charge endpoint',
    'retry backoff',
    'the ledger publisher',
    'currency conversion',
    'decline mapping',
  ],
  deps: ['github.com/stripe/stripe-go/v76', 'golang.org/x/net', 'github.com/jackc/pgx/v5', 'go.opentelemetry.io/otel', 'github.com/go-chi/chi/v5', 'google.golang.org/grpc'],
});
const SEARCH = mkRepo({
  name: 'search',
  kind: 'actions',
  team: [P.jonas, P.elena, P.kenji],
  prsPerDay: 2.5,
  nextPr: 388,
  version: '2.7.0',
  runNumber: 3311,
  jobs: SEARCH_JOBS,
  lang: 'python',
  description: 'Product search and autocomplete (FastAPI + OpenSearch)',
  displayName: 'Search',
  ownerTeam: 'search',
  tier: '2',
  titles: [
    'Boost in-stock products in ranking',
    'Add synonyms for apparel sizes',
    'Split German compound words',
    'Paginate with search_after instead of from/size',
    'Return facet counts for brands',
    'Cache autocomplete results',
    'Index product reviews',
    'Add a typo tolerance threshold',
    'Reindex with zero downtime via aliases',
    'Expose ranking explanations in debug mode',
    'Drop discontinued products from the index',
  ],
  subjects: [
    'the ranking function',
    'the analyzer',
    'autocomplete',
    'the indexer',
    'facet counts',
    'the search API',
    'synonym handling',
    'pagination',
    'the reindex job',
    'query parsing',
  ],
  deps: ['fastapi', 'pydantic', 'opensearch-py', 'uvicorn', 'pytest', 'ruff', 'httpx', 'orjson'],
});
const WORKER = mkRepo({
  name: 'worker',
  kind: 'gitlab',
  team: [P.tom, P.dana, P.lukas],
  prsPerDay: 2,
  nextPr: 420,
  version: null,
  runNumber: 2604,
  jobs: WORKER_JOBS,
  lang: 'ruby',
  description: 'Background jobs: emails, exports, invoices and webhooks (Sidekiq)',
  displayName: 'Worker',
  ownerTeam: 'platform',
  tier: '2',
  titles: [
    'Batch order confirmation emails',
    'Retry webhook deliveries with jitter',
    'Stream sales exports to S3',
    'Purge expired sessions nightly',
    'Render invoices in the customer locale',
    'Add a VAT breakdown to invoices',
    'Limit concurrent export jobs',
    'Move email sending to a dedicated queue',
    'Add a dead-letter queue for failed webhooks',
    'Log job durations to StatsD',
  ],
  subjects: [
    'the export job',
    'webhook delivery',
    'invoice rendering',
    'session purging',
    'email batching',
    'the job scheduler',
    'retry handling',
    'the S3 uploader',
    'queue configuration',
    'the mailer',
  ],
  deps: ['sidekiq', 'rails', 'aws-sdk-s3', 'prawn', 'rubocop', 'rspec-rails', 'redis', 'pg'],
});
const REPOS: Repo[] = [FE, CHECKOUT, PAYMENTS, SEARCH, WORKER];

const VERBS = [
  'Refactor',
  'Simplify',
  'Speed up',
  'Add tests for',
  'Clean up',
  'Add logging to',
  'Harden',
  'Document',
  'Fix an edge case in',
  'Add metrics for',
];
const FOLLOW_UPS = [
  'Address review comments',
  'Fix lint',
  'Add missing test',
  'Rename per review',
  'Handle the empty case',
  'Update snapshots',
  'Fix typo',
  'Simplify per review',
];
function nextTitle(r: Repo): string {
  if (rng.chance(0.45)) {
    if (r.titleQueue.length === 0) r.titleQueue = shuffled(r.titles);
    return r.titleQueue.pop()!;
  }
  return `${rng.pick(VERBS)} ${rng.pick(r.subjects)}`;
}
const nextDepTitle = (r: Repo): string =>
  `Update ${r.lang === 'go' ? 'module' : 'dependency'} ${rng.pick(r.deps)} to v${rng.int(1, 9)}.${rng.int(0, 30)}.${rng.int(0, 12)}`;
function bumpVersion(r: Repo, sha: string): string {
  if (!r.semver) return sha.slice(0, 7);
  if (rng.chance(0.25)) r.semver = [r.semver[0], r.semver[1] + 1, 0];
  else r.semver = [r.semver[0], r.semver[1], r.semver[2] + 1];
  return r.semver.join('.');
}
function recordDeployed(r: Repo, version: string, sha: string): void {
  r.deployed.push({ version, sha });
  r.lastDeployedSha = sha;
}
const inQuiet = (r: Repo, t: number): boolean => r.quiet.some(([a, b]) => t >= a && t <= b);
function afterQuiet(r: Repo, t: number): number {
  let x = t;
  for (const [a, b] of r.quiet) if (x >= a && x <= b) x = b + rng.int(5, 40) * MINUTE;
  return x;
}
/** Human reaction times shrink in live mode so the dev server shows activity within minutes. */
const react = (ms: number): number => (mode === 'live' ? Math.max(20 * SECOND, ms / 30) : ms);

// ---------------------------------------------------------------------------------------------
// Pull requests and CI runs

interface Commit {
  sha: string;
  message: string;
  author: Person;
  at: number;
}
interface PrSpec {
  repo: Repo;
  at: number;
  title: string;
  author: Person;
  labels?: string[];
  firstCommitAgo?: number;
  reviewAt?: number;
  reviewer?: Person;
  mergeAt?: number;
  mergedBy?: Person;
  breaksMain?: string;
  fixesMain?: boolean;
  deployFail?: string;
  retry?: { after: number; by: Person };
  argoFail?: string;
  closeUnmerged?: boolean;
  scripted?: boolean;
  onMainGreen?: (t: number, sha: string) => void;
}
interface Pr extends PrSpec {
  labels: string[];
  number: number;
  id: number;
  branch: string;
  commits: Commit[];
  head: string;
  baseSha: string;
  state: 'open' | 'merged' | 'closed';
  approved: boolean;
  green: boolean | null;
  mergeScheduled: boolean;
  mergedAt: number | null;
  mergeSha: string | null;
  closedAt: number | null;
  merger: Person | null;
  fixAttempts: number;
}

type JobStatus = 'success' | 'failed' | 'skipped';
interface JobRun {
  def: JobDef;
  id: number;
  uid: string;
  number: number;
  queuedAt: number;
  startedAt: number;
  finishedAt: number;
  status: JobStatus;
  tests: TestResult[];
  error: string | null;
  runner: string;
  carried: boolean;
}
interface Run {
  repo: Repo;
  id: number;
  uid: string;
  pipelineUid: string;
  number: number;
  attempt: number;
  branch: string;
  sha: string;
  before: string;
  message: string;
  author: Person;
  actor: Person;
  event: string;
  pr: Pr | null;
  main: boolean;
  createdAt: number;
  startedAt: number;
  finishedAt: number;
  status: 'success' | 'failed';
  jobs: JobRun[];
  deployFail: string | null;
  version: string | null;
}
interface SimOpts {
  breakTest?: string;
  deployFail?: string;
  noFlake?: boolean;
  jobFail?: string;
}

function runTests(def: JobDef, o: SimOpts, failName: string | null): TestResult[] {
  if (!def.tests) return [];
  return def.tests.map((d) => {
    const took = Math.max(1, Math.round(rng.lat(d.ms, 0.25)));
    if (o.breakTest === d.name && d.breakMsg) return { def: d, took, failed: true, message: d.breakMsg, type: 'Error' };
    if (failName === d.name) {
      const f = GENERIC_FAILURE[def.format ?? 'junit'];
      return { def: d, took, failed: true, message: f.message, type: f.type };
    }
    if (!o.noFlake && d.flaky && rng.chance(d.flaky)) {
      return { def: d, took: Math.round(took * 1.7), failed: true, message: d.flakyMsg ?? 'flaky', type: d.flakyType ?? 'Error' };
    }
    return { def: d, took, failed: false, message: '', type: '' };
  });
}

/** Job timings and outcomes for one attempt; successful jobs of the previous attempt are carried over. */
function simulate(r: Repo, main: boolean, start: number, o: SimOpts, prev: JobRun[] = []): JobRun[] {
  const out: JobRun[] = [];
  const byName = new Map<string, JobRun>();
  for (const def of r.jobs) {
    if (def.mainOnly && !main) continue;
    const old = prev.find((j) => j.def.name === def.name);
    if (old && old.status === 'success') {
      const carried = { ...old, carried: true };
      byName.set(def.name, carried);
      out.push(carried);
      continue;
    }
    const needs = (def.needs ?? []).map((n) => byName.get(n)).filter((j): j is JobRun => Boolean(j));
    const ready = Math.max(start, ...needs.map((j) => j.finishedAt));
    const queuedAt = ready + rng.int(1, 6) * SECOND;
    const runner =
      def.runner?.() ??
      (r.kind === 'gitlab' ? `gitlab-runner-${rng.int(1, 3)}` : r.kind === 'circleci' ? 'docker' : `GitHub Actions ${rng.int(2, 80)}`);
    const job: JobRun = {
      def,
      id: nextId(r.kind === 'gitlab' ? 7_400_000_000 : 31_500_000_000),
      uid: uuid(),
      number: ++r.jobNumber,
      queuedAt,
      startedAt: queuedAt,
      finishedAt: queuedAt,
      status: 'skipped',
      tests: [],
      error: null,
      runner,
      carried: false,
    };
    byName.set(def.name, job);
    out.push(job);
    if (needs.some((j) => j.status !== 'success')) continue;
    job.startedAt = queuedAt + Math.round(rng.lat(r.kind === 'gitlab' ? 9 : 5, 0.6) * SECOND);
    let duration = def.secs * SECOND * rng.lat(1, 0.12);
    const failName = o.jobFail === def.name && def.tests ? rng.pick(def.tests).name : null;
    job.tests = runTests(def, o, failName);
    job.status = 'success';
    if (job.tests.some((t) => t.failed)) {
      job.status = 'failed';
      job.error = 'Process completed with exit code 1.';
    } else if (o.jobFail === def.name) {
      job.status = 'failed';
      job.error = def.name === 'lint' || def.name === 'rubocop' ? 'Lint errors found' : 'Process completed with exit code 2.';
      duration *= 0.6;
    }
    if (def.deploy && o.deployFail) {
      job.status = 'failed';
      job.error = o.deployFail;
      duration = def.secs * SECOND + (r.kind === 'gitlab' ? 10 : 5) * MINUTE + rng.int(5, 40) * SECOND;
    }
    job.finishedAt = job.startedAt + Math.round(duration);
  }
  return out;
}

function newRun(r: Repo, at: number, fields: { branch: string; sha: string; before: string; message: string; author: Person; actor: Person; event: string; pr: Pr | null }, o: SimOpts): Run | null {
  const main = fields.branch === 'main';
  const jobs = simulate(r, main, at + rng.int(2, 8) * SECOND, o);
  if (jobs.length === 0) return null;
  return finishRun({
    repo: r,
    id: nextId(r.kind === 'gitlab' ? 1_480_000_000 : 11_800_000_000),
    uid: uuid(),
    pipelineUid: uuid(),
    number: ++r.runNumber,
    attempt: 1,
    ...fields,
    main,
    createdAt: at,
    startedAt: at,
    finishedAt: at,
    status: 'success',
    jobs,
    deployFail: o.deployFail ?? null,
    version: null,
  });
}
function finishRun(run: Run): Run {
  const live = run.jobs.filter((j) => !j.carried);
  run.startedAt = Math.min(...live.map((j) => j.startedAt));
  run.finishedAt = Math.max(...live.map((j) => j.finishedAt)) + rng.int(1, 4) * SECOND;
  run.status = run.jobs.some((j) => j.status === 'failed') ? 'failed' : 'success';
  return run;
}
/** Re-runs the failed jobs of a run (a new workflow in CircleCI, a new attempt elsewhere). */
function rerun(prev: Run, at: number, by: Person, o: SimOpts): Run | null {
  const jobs = simulate(prev.repo, prev.main, at + rng.int(2, 8) * SECOND, o, prev.jobs);
  if (!jobs.some((j) => !j.carried)) return null;
  const keepId = prev.repo.kind !== 'circleci';
  const run = finishRun({
    ...prev,
    id: keepId ? prev.id : nextId(11_800_000_000),
    uid: keepId ? prev.uid : uuid(),
    attempt: prev.attempt + 1,
    actor: by,
    createdAt: prev.repo.kind === 'circleci' ? at : prev.createdAt,
    startedAt: at,
    jobs,
    deployFail: o.deployFail ?? null,
  });
  // A retried GitLab job keeps its pipeline: the pipeline still started when the first attempt did.
  if (run && prev.repo.kind === 'gitlab') run.startedAt = prev.startedAt;
  return run;
}

// ---------------------------------------------------------------------------------------------
// GitHub payloads

const REPO_CREATED = Date.UTC(2021, 2, 4, 10, 22, 31);
/** Repository object; push payloads use epoch seconds for its timestamps. */
function ghRepo(r: Repo, pushedAt?: number): Json {
  const ts = (t: number): string | number => (pushedAt === undefined ? isoS(t) : Math.floor(t / SECOND));
  return {
    id: r.id,
    node_id: `R_kgDO${r.id.toString(36).toUpperCase()}`,
    name: r.name,
    full_name: `acme/${r.name}`,
    private: true,
    owner: ORG_OWNER,
    html_url: r.url,
    description: r.description,
    fork: false,
    url: `https://api.github.com/repos/acme/${r.name}`,
    created_at: ts(REPO_CREATED),
    updated_at: isoS(REPO_CREATED + 90 * DAY),
    pushed_at: ts(pushedAt ?? REPO_CREATED + 120 * DAY),
    git_url: `git://github.com/acme/${r.name}.git`,
    ssh_url: `git@github.com:acme/${r.name}.git`,
    clone_url: `${r.url}.git`,
    language: LANG_NAME[r.lang],
    visibility: 'private',
    default_branch: 'main',
    ...(pushedAt === undefined ? {} : { master_branch: 'main', organization: 'acme' }),
  };
}
const ghRepoMini = (r: Repo): Json => ({ id: r.id, name: r.name, full_name: `acme/${r.name}`, url: `https://api.github.com/repos/acme/${r.name}` });
const gitPerson = (p: Person): Json => ({ name: p.name, email: p.email, username: p.login });
function ghCommit(r: Repo, c: Commit): Json {
  return {
    id: c.sha,
    tree_id: rng.hex(40),
    distinct: true,
    message: c.message,
    timestamp: isoS(c.at),
    url: `${r.url}/commit/${c.sha}`,
    author: gitPerson(c.author),
    committer: c.author.bot ? gitPerson(c.author) : { name: 'GitHub', email: 'noreply@github.com', username: 'web-flow' },
    added: [],
    removed: [],
    modified: [],
  };
}
const LABEL_COLORS: Record<string, string> = { bug: 'd73a4a', enhancement: 'a2eeef', dependencies: '0366d6', hotfix: 'b60205' };
const STEP_SETUP: Record<string, string> = {
  typescript: 'actions/setup-node@v4',
  go: 'actions/setup-go@v5',
  python: 'actions/setup-python@v5',
  java: 'actions/setup-java@v4',
  ruby: 'ruby/setup-ruby@v1',
};
function actionSteps(r: Repo, j: JobRun, done: boolean): Json[] {
  const command = /^[A-Z]/.test(j.def.command) ? j.def.command : `Run ${j.def.command}`;
  const total = j.finishedAt - j.startedAt;
  const plan: [string, number][] = [
    ['Set up job', 2 * SECOND],
    ['Run actions/checkout@v4', 2 * SECOND],
    [`Run ${STEP_SETUP[r.lang]}`, 8 * SECOND],
    [command, Math.max(SECOND, total - 15 * SECOND)],
    ['Post Run actions/checkout@v4', SECOND],
    ['Complete job', 0],
  ];
  let t = j.startedAt;
  return plan.map(([name, ms], i) => {
    const s = t;
    t += ms;
    if (!done) {
      return { name, status: i === 0 ? 'in_progress' : 'pending', conclusion: null, number: i + 1, started_at: i === 0 ? isoS(s) : null, completed_at: null };
    }
    const conclusion = i === 3 && j.status === 'failed' ? 'failure' : 'success';
    return { name, status: 'completed', conclusion, number: i + 1, started_at: isoS(s), completed_at: isoS(t) };
  });
}
function ghPrRef(pr: Pr): Json {
  const r = pr.repo;
  return {
    url: `https://api.github.com/repos/acme/${r.name}/pulls/${pr.number}`,
    id: pr.id,
    number: pr.number,
    head: { ref: pr.branch, sha: pr.head, repo: ghRepoMini(r) },
    base: { ref: 'main', sha: pr.baseSha, repo: ghRepoMini(r) },
  };
}

function emitActions(run: Run): void {
  const r = run.repo;
  const api = `https://api.github.com/repos/acme/${r.name}`;
  const wr = (action: string, t: number): Json => {
    const done = action === 'completed';
    return {
      action,
      workflow_run: {
        id: run.id,
        name: r.workflow,
        node_id: `WFR_kwLO${run.id.toString(36).toUpperCase()}`,
        head_branch: run.branch,
        head_sha: run.sha,
        path: '.github/workflows/ci.yml',
        display_title: run.pr ? run.pr.title : firstLine(run.message),
        run_number: run.number,
        event: run.event,
        status: action === 'requested' ? 'queued' : done ? 'completed' : 'in_progress',
        conclusion: done ? (run.status === 'success' ? 'success' : 'failure') : null,
        workflow_id: r.workflowId,
        check_suite_id: run.id + 7,
        url: `${api}/actions/runs/${run.id}`,
        html_url: `${r.url}/actions/runs/${run.id}`,
        pull_requests: run.pr ? [ghPrRef(run.pr)] : [],
        created_at: isoS(run.createdAt),
        updated_at: isoS(t),
        actor: ghUser(run.author),
        triggering_actor: ghUser(run.actor),
        run_attempt: run.attempt,
        run_started_at: isoS(run.startedAt),
        jobs_url: `${api}/actions/runs/${run.id}/jobs`,
        logs_url: `${api}/actions/runs/${run.id}/logs`,
        head_commit: {
          id: run.sha,
          tree_id: rng.hex(40),
          message: run.message,
          timestamp: isoS(run.createdAt - 20 * SECOND),
          author: { name: run.author.name, email: run.author.email },
          committer: { name: run.author.name, email: run.author.email },
        },
        repository: ghRepoMini(r),
        head_repository: ghRepoMini(r),
      },
      workflow: { id: r.workflowId, name: r.workflow, path: '.github/workflows/ci.yml', state: 'active' },
      repository: ghRepo(r),
      organization: ORG,
      sender: ghUser(run.actor),
    };
  };
  const wj = (j: JobRun, phase: 'queued' | 'in_progress' | 'completed'): Json => ({
    action: phase,
    workflow_job: {
      id: j.id,
      run_id: run.id,
      workflow_name: r.workflow,
      head_branch: run.branch,
      run_url: `${api}/actions/runs/${run.id}`,
      run_attempt: run.attempt,
      node_id: `CR_kwDO${j.id.toString(36).toUpperCase()}`,
      head_sha: run.sha,
      url: `${api}/actions/jobs/${j.id}`,
      html_url: `${r.url}/actions/runs/${run.id}/job/${j.id}`,
      status: phase,
      conclusion: phase === 'completed' ? (j.status === 'failed' ? 'failure' : j.status) : null,
      created_at: isoS(j.queuedAt),
      started_at: isoS(phase === 'queued' ? j.queuedAt : j.startedAt),
      completed_at: phase === 'completed' ? isoS(j.finishedAt) : null,
      name: j.def.name,
      steps: phase === 'queued' || j.status === 'skipped' ? [] : actionSteps(r, j, phase === 'completed'),
      check_run_url: `${api}/check-runs/${j.id}`,
      labels: ['ubuntu-latest'],
      runner_id: phase === 'queued' || j.status === 'skipped' ? null : (j.id % 1000) + 1,
      runner_name: phase === 'queued' || j.status === 'skipped' ? null : j.runner,
      runner_group_id: 2,
      runner_group_name: 'GitHub Actions',
    },
    repository: ghRepo(r),
    organization: ORG,
    sender: ghUser(run.actor),
  });
  hook('github', 'workflow_run', run.createdAt, () => wr('requested', run.createdAt), { ci: true, liveOnly: true });
  hook('github', 'workflow_run', run.startedAt, () => wr('in_progress', run.startedAt), { ci: true, liveOnly: true });
  for (const j of run.jobs) {
    if (j.carried) continue;
    hook('github', 'workflow_job', j.queuedAt, () => wj(j, 'queued'), { ci: true, liveOnly: true });
    if (j.status !== 'skipped') hook('github', 'workflow_job', j.startedAt, () => wj(j, 'in_progress'), { ci: true, liveOnly: true });
    hook('github', 'workflow_job', j.finishedAt, () => wj(j, 'completed'), { ci: true });
    if (j.def.deploy && j.status !== 'skipped') {
      run.version ??= bumpVersion(r, run.sha);
      githubDeployment(r, {
        start: j.startedAt + 2 * SECOND,
        end: j.finishedAt,
        sha: run.sha,
        ref: 'main',
        version: run.version,
        creator: run.actor,
        ok: j.status === 'success',
        error: j.error,
        logUrl: `${r.url}/actions/runs/${run.id}/job/${j.id}`,
      });
    }
  }
  hook('github', 'workflow_run', run.finishedAt, () => wr('completed', run.finishedAt), { ci: true });
}

interface GhDeploy {
  start: number;
  end: number;
  sha: string;
  ref: string;
  version: string;
  creator: Person;
  ok: boolean;
  error?: string | null;
  logUrl: string;
  description?: string;
}
function githubDeployment(r: Repo, o: GhDeploy): void {
  const id = nextId(2_100_000_000);
  const api = `https://api.github.com/repos/acme/${r.name}`;
  const envUrl = `https://${r.name === 'shop-frontend' ? 'shop' : r.name}.acme.example`;
  const deployment = (): Json => ({
    url: `${api}/deployments/${id}`,
    id,
    node_id: `DE_kwDO${id.toString(36).toUpperCase()}`,
    task: 'deploy',
    original_environment: 'production',
    environment: 'production',
    description: o.description ?? null,
    created_at: isoS(o.start),
    updated_at: isoS(o.start),
    statuses_url: `${api}/deployments/${id}/statuses`,
    repository_url: api,
    creator: ghUser(o.creator),
    sha: o.sha,
    ref: o.ref,
    payload: { service: r.name, version: o.version },
    transient_environment: false,
    production_environment: true,
    performed_via_github_app: null,
  });
  const status = (state: string, t: number): Json => {
    const statusId = nextId(9_800_000_000);
    return {
      action: 'created',
      deployment_status: {
        url: `${api}/deployments/${id}/statuses/${statusId}`,
        id: statusId,
        node_id: `DES_kwDO${statusId.toString(36).toUpperCase()}`,
        state,
        creator: ghUser(o.creator),
        description: state === 'failure' ? (o.error ?? 'Deployment failed') : '',
        environment: 'production',
        target_url: o.logUrl,
        log_url: o.logUrl,
        environment_url: envUrl,
        created_at: isoS(t),
        updated_at: isoS(t),
        deployment_url: `${api}/deployments/${id}`,
        repository_url: api,
      },
      deployment: deployment(),
      check_run: null,
      workflow: null,
      workflow_run: null,
      repository: ghRepo(r),
      organization: ORG,
      sender: ghUser(o.creator),
    };
  };
  hook('github', 'deployment', o.start, () => ({
    action: 'created',
    deployment: deployment(),
    workflow: null,
    workflow_run: null,
    repository: ghRepo(r),
    organization: ORG,
    sender: ghUser(o.creator),
  }));
  hook('github', 'deployment_status', o.start + SECOND, () => status('in_progress', o.start + SECOND), { liveOnly: true });
  hook('github', 'deployment_status', o.end, () => status(o.ok ? 'success' : 'failure', o.end));
  if (o.ok) atTime(o.end, () => recordDeployed(r, o.version, o.sha));
}

// ---------------------------------------------------------------------------------------------
// CircleCI payloads

const CIRCLE_WEBHOOK = uuid();
const CIRCLE_PROJECT = uuid();
const CIRCLE_ORG = uuid();
function emitCircle(run: Run): void {
  const r = run.repo;
  const wfUrl = `https://app.circleci.com/pipelines/github/acme/${r.name}/${run.number}/workflows/${run.uid}`;
  const author = { name: run.author.name, email: run.author.email };
  const base = (type: string, t: number): Json => ({
    id: uuid(),
    type,
    happened_at: iso(t),
    webhook: { id: CIRCLE_WEBHOOK, name: 'Opsvorn' },
    project: { id: CIRCLE_PROJECT, name: r.name, slug: `gh/acme/${r.name}` },
    organization: { id: CIRCLE_ORG, name: 'acme' },
    workflow: {
      id: run.uid,
      name: r.workflow,
      created_at: iso(run.createdAt),
      stopped_at: type === 'workflow-completed' ? iso(run.finishedAt) : null,
      url: wfUrl,
      ...(type === 'workflow-completed' ? { status: run.status } : {}),
    },
    pipeline: {
      id: run.pipelineUid,
      number: run.number,
      created_at: iso(run.createdAt),
      trigger: { type: 'webhook' },
      vcs: {
        provider_name: 'github',
        origin_repository_url: r.url,
        target_repository_url: r.url,
        revision: run.sha,
        commit: {
          subject: firstLine(run.message),
          body: '',
          author,
          authored_at: iso(run.createdAt - 40 * SECOND),
          committer: author,
          committed_at: iso(run.createdAt - 40 * SECOND),
        },
        branch: run.branch,
      },
    },
  });
  for (const j of run.jobs) {
    if (j.carried || j.status === 'skipped') continue;
    hook(
      'circleci',
      'job-completed',
      j.finishedAt,
      () => ({
        ...base('job-completed', j.finishedAt),
        job: { id: j.uid, name: j.def.name, number: j.number, status: j.status, started_at: iso(j.startedAt), stopped_at: iso(j.finishedAt) },
      }),
      { ci: true },
    );
  }
  hook('circleci', 'workflow-completed', run.finishedAt, () => base('workflow-completed', run.finishedAt), { ci: true });
}

// ---------------------------------------------------------------------------------------------
// GitLab payloads

function glProject(r: Repo): Json {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    web_url: r.url,
    avatar_url: null,
    git_ssh_url: `git@gitlab.com:acme/${r.name}.git`,
    git_http_url: `${r.url}.git`,
    namespace: 'acme',
    visibility_level: 0,
    path_with_namespace: `acme/${r.name}`,
    default_branch: 'main',
    ci_config_path: null,
    homepage: r.url,
    url: `git@gitlab.com:acme/${r.name}.git`,
    ssh_url: `git@gitlab.com:acme/${r.name}.git`,
    http_url: `${r.url}.git`,
  };
}
const glRepository = (r: Repo): Json => ({
  name: r.name,
  url: `git@gitlab.com:acme/${r.name}.git`,
  description: r.description,
  homepage: r.url,
  git_http_url: `${r.url}.git`,
  git_ssh_url: `git@gitlab.com:acme/${r.name}.git`,
  visibility_level: 0,
});
const glRunner = (j: JobRun): Json => ({
  id: 3_100_000 + Number(j.runner.replace(/\D/g, '') || 1),
  description: j.runner,
  runner_type: 'group_type',
  active: true,
  is_shared: false,
  tags: ['docker', 'linux'],
});
function glJobStatusAt(j: JobRun, t: number): string {
  if (j.carried || t >= j.finishedAt) return j.status;
  if (t < j.queuedAt) return 'created';
  if (t < j.startedAt || j.status === 'skipped') return 'pending';
  return 'running';
}
const secsBetween = (a: number, b: number): number => Math.round((b - a) / 100) / 10;
function glBuild(run: Run, j: JobRun, t: number): Json {
  const status = glJobStatusAt(j, t);
  const started = status === 'running' || status === 'success' || status === 'failed';
  const done = status === 'success' || status === 'failed' || status === 'skipped';
  return {
    id: j.id,
    stage: j.def.stage ?? 'test',
    name: j.def.name,
    status,
    created_at: glTime(j.queuedAt),
    started_at: started ? glTime(j.startedAt) : null,
    finished_at: done && status !== 'skipped' ? glTime(j.finishedAt) : null,
    duration: done && started ? secsBetween(j.startedAt, j.finishedAt) : null,
    queued_duration: started ? secsBetween(j.queuedAt, j.startedAt) : null,
    failure_reason: status === 'failed' ? 'script_failure' : null,
    when: 'on_success',
    manual: false,
    allow_failure: false,
    user: glUser(run.actor),
    runner: started ? glRunner(j) : null,
    artifacts_file: { filename: j.tests.length ? 'rspec.xml' : null, size: j.tests.length ? 18_000 + j.tests.length * 400 : null },
    environment: j.def.deploy ? { name: 'production', action: 'start', deployment_tier: 'production' } : null,
  };
}
function glPipelinePayload(run: Run, status: string, t: number): Json {
  const r = run.repo;
  const done = status === 'success' || status === 'failed';
  return {
    object_kind: 'pipeline',
    object_attributes: {
      id: run.id,
      iid: run.number,
      name: null,
      ref: run.branch,
      tag: false,
      sha: run.sha,
      before_sha: run.before,
      source: run.event,
      status,
      detailed_status: status === 'success' ? 'passed' : status,
      stages: ['install', 'test', 'deploy'],
      created_at: glTime(run.createdAt),
      finished_at: done ? glTime(run.finishedAt) : null,
      duration: done ? Math.round((run.finishedAt - run.startedAt) / SECOND) : null,
      queued_duration: status === 'pending' ? null : Math.round((run.startedAt - run.createdAt) / SECOND),
      variables: [],
      url: `${r.url}/-/pipelines/${run.id}`,
    },
    merge_request: null,
    user: glUser(run.actor),
    project: glProject(r),
    commit: {
      id: run.sha,
      message: run.message,
      title: firstLine(run.message),
      timestamp: isoS(run.createdAt - 30 * SECOND),
      url: `${r.url}/-/commit/${run.sha}`,
      author: { name: run.author.name, email: run.author.email },
    },
    builds: run.jobs.map((j) => glBuild(run, j, t)),
  };
}
function glJobPayload(run: Run, j: JobRun, status: string): Json {
  const r = run.repo;
  const started = status === 'running' || status === 'success' || status === 'failed';
  const done = status === 'success' || status === 'failed' || status === 'skipped';
  return {
    object_kind: 'build',
    ref: run.branch,
    tag: false,
    before_sha: run.before,
    sha: run.sha,
    retries_count: run.attempt - 1,
    build_id: j.id,
    build_name: j.def.name,
    build_stage: j.def.stage ?? 'test',
    build_status: status,
    build_created_at: glTime(j.queuedAt),
    build_started_at: started ? glTime(j.startedAt) : null,
    build_finished_at: done && status !== 'skipped' ? glTime(j.finishedAt) : null,
    build_duration: done && started ? secsBetween(j.startedAt, j.finishedAt) : null,
    build_queued_duration: started ? secsBetween(j.queuedAt, j.startedAt) : null,
    build_allow_failure: false,
    build_failure_reason: status === 'failed' ? 'script_failure' : 'unknown_failure',
    pipeline_id: run.id,
    runner: started ? glRunner(j) : null,
    project_id: r.id,
    project_name: `acme / ${r.name}`,
    user: glUser(run.actor),
    commit: {
      id: run.sha,
      name: null,
      sha: run.sha,
      message: run.message,
      author_name: run.author.name,
      author_email: run.author.email,
      author_url: `https://gitlab.com/${run.author.login}`,
      status: done ? run.status : 'running',
      duration: null,
      started_at: glTime(run.startedAt),
      finished_at: null,
    },
    repository: glRepository(r),
    project: glProject(r),
    environment: j.def.deploy ? { name: 'production', action: 'start', deployment_tier: 'production' } : null,
  };
}
function emitGitlab(run: Run): void {
  hook('gitlab', 'pipeline', run.createdAt, () => glPipelinePayload(run, 'pending', run.createdAt), { ci: true, liveOnly: true });
  hook('gitlab', 'pipeline', run.startedAt, () => glPipelinePayload(run, 'running', run.startedAt), { ci: true, liveOnly: true });
  for (const j of run.jobs) {
    if (j.carried) continue;
    hook('gitlab', 'build', j.queuedAt, () => glJobPayload(run, j, 'pending'), { ci: true, liveOnly: true });
    if (j.status !== 'skipped') hook('gitlab', 'build', j.startedAt, () => glJobPayload(run, j, 'running'), { ci: true, liveOnly: true });
    hook('gitlab', 'build', j.finishedAt, () => glJobPayload(run, j, j.status), { ci: true });
    if (j.def.deploy && j.status !== 'skipped') glDeployment(run, j);
  }
  hook('gitlab', 'pipeline', run.finishedAt, () => glPipelinePayload(run, run.status, run.finishedAt), { ci: true });
}
function glDeployment(run: Run, j: JobRun): void {
  const r = run.repo;
  const depId = nextId(52_000_000);
  const payload = (status: string, t: number): Json => ({
    object_kind: 'deployment',
    status,
    status_changed_at: glTime(t),
    deployment_id: depId,
    deployable_id: j.id,
    deployable_url: `${r.url}/-/jobs/${j.id}`,
    environment: 'production',
    environment_tier: 'production',
    environment_slug: 'production',
    environment_external_url: `https://${r.name}.acme.example`,
    project: glProject(r),
    short_sha: run.sha.slice(0, 8),
    user: glUser(run.actor),
    user_url: `https://gitlab.com/${run.actor.login}`,
    commit_url: `${r.url}/-/commit/${run.sha}`,
    commit_title: firstLine(run.message),
    ref: run.branch,
  });
  hook('gitlab', 'deployment', j.startedAt, () => payload('running', j.startedAt));
  hook('gitlab', 'deployment', j.finishedAt, () => payload(j.status === 'success' ? 'success' : 'failed', j.finishedAt));
  if (j.status === 'success') atTime(j.finishedAt, () => recordDeployed(r, run.sha.slice(0, 8), run.sha));
}

/** Sends a run's webhooks and, once it has finished, its JUnit reports. */
function emitRun(run: Run): void {
  const r = run.repo;
  if (r.kind === 'actions') emitActions(run);
  else if (r.kind === 'circleci') emitCircle(run);
  else emitGitlab(run);
  const lag = r.kind === 'actions' ? 2500 : 3000;
  for (const j of run.jobs) {
    if (j.carried || !j.tests.length) continue;
    const q: JunitQuery = {
      repository_url: r.url,
      service: r.name,
      branch: run.branch,
      sha: run.sha,
      pipeline: r.workflow,
      run_id: r.kind === 'circleci' ? run.uid : String(run.id),
      job: j.def.name,
    };
    junit(q, run.finishedAt + lag, () => junitXml(`${r.name} ${j.def.name}`, j.tests));
  }
}

// ---------------------------------------------------------------------------------------------
// Pushes, pull requests and merges

interface PushOpts {
  branch: string;
  before: string;
  after: string;
  commits: Commit[];
  pusher: Person;
  created?: boolean;
}
function gitPush(r: Repo, t: number, o: PushOpts): void {
  const ref = `refs/heads/${o.branch}`;
  if (r.kind === 'gitlab') {
    hook('gitlab', 'push', t, () => ({
      object_kind: 'push',
      event_name: 'push',
      before: o.before,
      after: o.after,
      ref,
      ref_protected: o.branch === 'main',
      checkout_sha: o.after,
      message: null,
      user_id: o.pusher.id,
      user_name: o.pusher.name,
      user_username: o.pusher.login,
      user_email: '',
      user_avatar: gravatar(o.pusher.email),
      project_id: r.id,
      project: glProject(r),
      commits: o.commits.map((c) => ({
        id: c.sha,
        message: c.message,
        title: firstLine(c.message),
        timestamp: isoS(c.at),
        url: `${r.url}/-/commit/${c.sha}`,
        author: { name: c.author.name, email: c.author.email },
        added: [],
        modified: [],
        removed: [],
      })),
      total_commits_count: o.commits.length,
      push_options: {},
      repository: glRepository(r),
    }));
    return;
  }
  hook('github', 'push', t, () => ({
    ref,
    before: o.before,
    after: o.after,
    repository: ghRepo(r, t),
    pusher: { name: o.pusher.login, email: o.pusher.email },
    organization: ORG,
    sender: ghUser(o.pusher),
    created: o.created === true,
    deleted: false,
    forced: false,
    base_ref: null,
    compare: `${r.url}/compare/${o.before.slice(0, 12)}...${o.after.slice(0, 12)}`,
    commits: o.commits.map((c) => ghCommit(r, c)),
    head_commit: o.commits.length ? ghCommit(r, o.commits[o.commits.length - 1]) : null,
  }));
}

function ghPrObject(pr: Pr, t: number): Json {
  const r = pr.repo;
  const api = `https://api.github.com/repos/acme/${r.name}`;
  const merged = pr.state === 'merged';
  const open = pr.state === 'open';
  return {
    url: `${api}/pulls/${pr.number}`,
    id: pr.id,
    node_id: `PR_kwDO${pr.id.toString(36).toUpperCase()}`,
    html_url: `${r.url}/pull/${pr.number}`,
    diff_url: `${r.url}/pull/${pr.number}.diff`,
    patch_url: `${r.url}/pull/${pr.number}.patch`,
    issue_url: `${api}/issues/${pr.number}`,
    number: pr.number,
    state: open ? 'open' : 'closed',
    locked: false,
    title: pr.title,
    user: ghUser(pr.author),
    body: pr.author.bot ? `This PR contains the following updates:\n\n${pr.title.replace(/^Update /, '')}` : '',
    created_at: isoS(pr.at),
    updated_at: isoS(t),
    closed_at: pr.closedAt ? isoS(pr.closedAt) : null,
    merged_at: pr.mergedAt ? isoS(pr.mergedAt) : null,
    merge_commit_sha: pr.mergeSha,
    assignee: null,
    assignees: [],
    requested_reviewers: [],
    requested_teams: [],
    labels: pr.labels.map((name, i) => ({
      id: 4_200_000_000 + i,
      node_id: `LA_kwDO${name.toUpperCase()}`,
      url: `${api}/labels/${name}`,
      name,
      color: LABEL_COLORS[name] ?? 'ededed',
      default: name === 'bug' || name === 'enhancement',
      description: null,
    })),
    milestone: null,
    draft: false,
    head: { label: `acme:${pr.branch}`, ref: pr.branch, sha: pr.head, user: ORG_OWNER, repo: ghRepo(r) },
    base: { label: 'acme:main', ref: 'main', sha: pr.baseSha, user: ORG_OWNER, repo: ghRepo(r) },
    author_association: pr.author.bot ? 'CONTRIBUTOR' : 'MEMBER',
    auto_merge: null,
    merged,
    mergeable: open ? true : null,
    mergeable_state: open ? 'clean' : 'unknown',
    merged_by: merged && pr.merger ? ghUser(pr.merger) : null,
    comments: 0,
    review_comments: 0,
    maintainer_can_modify: false,
    commits: pr.commits.length,
    additions: (pr.id % 380) + 4,
    deletions: (pr.id % 95) + 1,
    changed_files: (pr.id % 11) + 1,
  };
}
const glLabel = (name: string): Json => ({
  id: 3_300_000 + name.length * 17,
  title: name,
  color: `#${LABEL_COLORS[name] ?? 'ededed'}`,
  project_id: null,
  type: 'GroupLabel',
  group_id: 77_210_402,
});
function glMrPayload(pr: Pr, action: string, t: number, sender: Person): Json {
  const r = pr.repo;
  const last = pr.commits[pr.commits.length - 1];
  const merged = pr.state === 'merged';
  return {
    object_kind: 'merge_request',
    event_type: 'merge_request',
    user: glUser(sender),
    project: glProject(r),
    repository: glRepository(r),
    object_attributes: {
      id: pr.id,
      iid: pr.number,
      title: pr.title,
      description: '',
      state: pr.state === 'open' ? 'opened' : pr.state,
      action,
      created_at: glTime(pr.at),
      updated_at: glTime(t),
      source_branch: pr.branch,
      target_branch: 'main',
      source_project_id: r.id,
      target_project_id: r.id,
      author_id: pr.author.id,
      merge_status: 'can_be_merged',
      detailed_merge_status: pr.state === 'open' ? 'mergeable' : 'not_open',
      url: `${r.url}/-/merge_requests/${pr.number}`,
      last_commit: {
        id: last.sha,
        message: last.message,
        title: firstLine(last.message),
        timestamp: isoS(last.at),
        url: `${r.url}/-/commit/${last.sha}`,
        author: { name: last.author.name, email: last.author.email },
      },
      merge_commit_sha: merged ? pr.mergeSha : null,
      squash_commit_sha: merged ? pr.mergeSha : null,
      squash: true,
      work_in_progress: false,
      draft: false,
      blocking_discussions_resolved: true,
      labels: pr.labels.map(glLabel),
    },
    labels: pr.labels.map(glLabel),
    changes: {},
    assignees: [glUser(pr.author)],
    reviewers: [],
  };
}

function prEvent(pr: Pr, action: 'opened' | 'synchronize' | 'closed', t: number, sender: Person): void {
  const r = pr.repo;
  if (r.kind === 'gitlab') {
    const glAction = action === 'opened' ? 'open' : action === 'synchronize' ? 'update' : pr.state === 'merged' ? 'merge' : 'close';
    hook('gitlab', 'merge_request', t, () => glMrPayload(pr, glAction, t, sender));
    return;
  }
  hook('github', 'pull_request', t, () => ({
    action,
    number: pr.number,
    pull_request: ghPrObject(pr, t),
    repository: ghRepo(r),
    organization: ORG,
    sender: ghUser(sender),
  }));
}
function reviewEvent(pr: Pr, t: number, reviewer: Person, state: 'approved' | 'changes_requested'): void {
  const r = pr.repo;
  if (r.kind === 'gitlab') {
    if (state === 'approved') hook('gitlab', 'merge_request', t, () => glMrPayload(pr, 'approved', t, reviewer));
    return;
  }
  hook('github', 'pull_request_review', t, () => {
    const id = nextId(2_000_000_000);
    return {
      action: 'submitted',
      review: {
        id,
        node_id: `PRR_kwDO${id.toString(36).toUpperCase()}`,
        user: ghUser(reviewer),
        body: state === 'approved' ? rng.pick(['LGTM', 'Looks good, thanks!', '', 'Nice, ship it']) : rng.pick(['A couple of nits inline.', 'Can we add a test for this?', 'Let us handle the empty case too.']),
        commit_id: pr.head,
        submitted_at: isoS(t),
        state,
        html_url: `${r.url}/pull/${pr.number}#pullrequestreview-${id}`,
        author_association: 'MEMBER',
      },
      pull_request: ghPrObject(pr, t),
      repository: ghRepo(r),
      organization: ORG,
      sender: ghUser(reviewer),
    };
  });
}

function openPr(spec: PrSpec): Pr {
  const r = spec.repo;
  const pr: Pr = {
    ...spec,
    labels: spec.labels ?? [],
    number: 0,
    id: 0,
    branch: '',
    commits: [],
    head: '',
    baseSha: '',
    state: 'open',
    approved: false,
    green: null,
    mergeScheduled: false,
    mergedAt: null,
    mergeSha: null,
    closedAt: null,
    merger: null,
    fixAttempts: 0,
  };
  atTime(spec.at - rng.int(30, 120) * SECOND, (t) => {
    pr.number = r.nextPr++;
    pr.id = nextId(1_700_000_000);
    pr.branch = spec.author.bot ? `renovate/${slug(spec.title.replace(/^Update (dependency|module) /, ''))}` : `${spec.author.login}/${slug(spec.title)}`;
    pr.baseSha = r.head;
    const n = spec.scripted || spec.author.bot ? 1 : rng.int(1, 3);
    const first = t - (spec.firstCommitAgo ?? (spec.author.bot ? rng.int(1, 5) * MINUTE : rng.between(20 * MINUTE, 5 * HOUR)));
    for (let i = 0; i < n; i++) {
      const at = n === 1 ? first : first + ((t - 2 * MINUTE - first) * i) / (n - 1);
      pr.commits.push({ sha: newSha(), message: i === 0 ? spec.title : rng.pick(FOLLOW_UPS), author: spec.author, at: Math.round(at) });
    }
    pr.head = pr.commits[pr.commits.length - 1].sha;
    gitPush(r, t, { branch: pr.branch, before: ZERO_SHA, after: pr.head, commits: pr.commits, pusher: spec.author, created: true });
    prEvent(pr, 'opened', spec.at, spec.author);
    branchRun(pr, spec.at + rng.int(5, 25) * SECOND, spec.author);
    if (spec.closeUnmerged) {
      atTime(workTime(spec.at + react(rng.between(1, 4) * DAY)), (tc) => closePr(pr, tc, spec.author));
      return;
    }
    const others = r.team.filter((p) => p.key !== spec.author.key);
    const reviewer = spec.reviewer ?? rng.pick(others.length ? others : r.team);
    if (spec.mergeAt !== undefined) {
      pr.mergeScheduled = true;
      const reviewAt = spec.reviewAt ?? spec.mergeAt - 10 * MINUTE;
      atTime(reviewAt, (ta) => {
        pr.approved = true;
        reviewEvent(pr, ta, reviewer, 'approved');
      });
      atTime(spec.mergeAt, (tm) => merge(pr, tm, spec.mergedBy ?? spec.author));
      return;
    }
    const reviewAt = workTime(spec.at + react(rng.lat(2.5 * HOUR, 0.8)));
    if (!spec.author.bot && rng.chance(0.3)) {
      atTime(reviewAt, (tr) => reviewEvent(pr, tr, reviewer, 'changes_requested'));
      const fixAt = workTime(reviewAt + react(rng.lat(50 * MINUTE, 0.7)));
      atTime(fixAt, (tf) => pushToPr(pr, tf, rng.pick(FOLLOW_UPS)));
      atTime(workTime(fixAt + react(rng.lat(70 * MINUTE, 0.7))), (ta) => approve(pr, ta, reviewer));
    } else atTime(reviewAt, (ta) => approve(pr, ta, reviewer));
  });
  return pr;
}
function approve(pr: Pr, t: number, reviewer: Person): void {
  if (pr.state !== 'open') return;
  reviewEvent(pr, t, reviewer, 'approved');
  pr.approved = true;
  maybeMerge(pr, t);
}
function maybeMerge(pr: Pr, t: number): void {
  if (pr.state !== 'open' || !pr.approved || pr.green !== true || pr.mergeScheduled) return;
  pr.mergeScheduled = true;
  const at = afterQuiet(pr.repo, workTime(t + react(rng.lat(25 * MINUTE, 0.8))));
  atTime(at, (tm) => merge(pr, tm, pr.mergedBy ?? pr.author));
}
function pushToPr(pr: Pr, t: number, message: string): void {
  if (pr.state !== 'open') return;
  const c: Commit = { sha: newSha(), message, author: pr.author, at: t - rng.int(1, 5) * MINUTE };
  const before = pr.head;
  pr.commits.push(c);
  pr.head = c.sha;
  pr.green = null;
  gitPush(pr.repo, t, { branch: pr.branch, before, after: c.sha, commits: [c], pusher: pr.author });
  prEvent(pr, 'synchronize', t + SECOND, pr.author);
  branchRun(pr, t + rng.int(5, 25) * SECOND, pr.author);
}
function closePr(pr: Pr, t: number, by: Person): void {
  if (pr.state !== 'open') return;
  pr.state = 'closed';
  pr.closedAt = t;
  prEvent(pr, 'closed', t, by);
}

function branchRun(pr: Pr, at: number, actor: Person): void {
  atTime(at, (t) => {
    if (pr.state !== 'open') return;
    const r = pr.repo;
    const o: SimOpts = { noFlake: pr.scripted };
    if (!pr.scripted && pr.fixAttempts === 0 && rng.chance(0.07)) o.jobFail = rng.pick(r.jobs.filter((j) => !j.mainOnly)).name;
    const last = pr.commits[pr.commits.length - 1];
    const event = r.kind === 'actions' ? 'pull_request' : 'push';
    const run = newRun(r, t, { branch: pr.branch, sha: pr.head, before: pr.baseSha, message: last.message, author: pr.author, actor, event, pr }, o);
    if (!run) return;
    emitRun(run);
    atTime(run.finishedAt + 5 * SECOND, (tf) => onBranchDone(pr, run, tf, Boolean(o.jobFail)));
  });
}
function onBranchDone(pr: Pr, run: Run, t: number, mistake: boolean): void {
  if (pr.state !== 'open' || run.sha !== pr.head) return;
  if (run.status === 'success') {
    pr.green = true;
    maybeMerge(pr, t);
    return;
  }
  pr.green = false;
  if (mistake) {
    pr.fixAttempts++;
    atTime(workTime(t + react(rng.lat(40 * MINUTE, 0.6))), (tf) => pushToPr(pr, tf, rng.pick(['Fix failing test', 'Fix lint', 'Fix build', 'Fix CI'])));
    return;
  }
  // A flaky failure: the author re-runs the failed jobs.
  atTime(t + react(rng.lat(12 * MINUTE, 0.6)), (tr) => {
    if (pr.state !== 'open' || pr.head !== run.sha) return;
    const again = rerun(run, tr, pr.author, { noFlake: run.attempt >= 2 });
    if (!again) return;
    emitRun(again);
    atTime(again.finishedAt + 5 * SECOND, (tf) => onBranchDone(pr, again, tf, false));
  });
}

function merge(pr: Pr, t: number, by: Person): void {
  if (pr.state !== 'open') return;
  const r = pr.repo;
  const before = r.head;
  const sha = newSha();
  const message = r.kind === 'gitlab' ? `${pr.title}\n\nSee merge request acme/${r.name}!${pr.number}` : `${pr.title} (#${pr.number})`;
  pr.state = 'merged';
  pr.mergedAt = t;
  pr.closedAt = t;
  pr.mergeSha = sha;
  pr.merger = by;
  r.head = sha;
  if (pr.breaksMain) r.broken = pr.breaksMain;
  if (pr.fixesMain) r.broken = null;
  prEvent(pr, 'closed', t, by);
  gitPush(r, t + 2 * SECOND, { branch: 'main', before, after: sha, commits: [{ sha, message, author: pr.author, at: t }], pusher: by });
  mainRun(r, pr, t + rng.int(5, 20) * SECOND, by, sha, before, message);
}
function mainRun(r: Repo, pr: Pr | null, at: number, actor: Person, sha: string, before: string, message: string): void {
  atTime(at, (t) => {
    const o: SimOpts = { breakTest: r.broken ?? undefined, deployFail: pr?.deployFail, noFlake: pr?.scripted };
    const run = newRun(r, t, { branch: 'main', sha, before, message, author: pr?.author ?? actor, actor, event: 'push', pr: null }, o);
    if (!run) return;
    emitRun(run);
    atTime(run.finishedAt + 5 * SECOND, (tf) => onMainDone(run, pr, tf));
  });
}
function onMainDone(run: Run, pr: Pr | null, t: number): void {
  const r = run.repo;
  if (run.status === 'success') {
    if (r.head === run.sha) lastGreen.set(r, run.sha);
    pr?.onMainGreen?.(t, run.sha);
    if (r === CHECKOUT) argoSync(r, run, t + react(rng.int(60, 180) * SECOND), pr?.argoFail);
    return;
  }
  if (run.deployFail && pr?.retry) {
    const { after, by } = pr.retry;
    atTime(run.finishedAt + after, (tr) => {
      const again = rerun(run, tr, by, { noFlake: true });
      if (!again) return;
      emitRun(again);
      atTime(again.finishedAt + 5 * SECOND, (tf) => onMainDone(again, pr, tf));
    });
    return;
  }
  if (r.broken || run.attempt >= 3) return;
  // Main is red for another reason (a flaky test): someone re-runs the failed jobs.
  atTime(t + react(rng.lat(20 * MINUTE, 0.6)), (tr) => {
    if (r.head !== run.sha) return;
    const again = rerun(run, tr, pr?.author ?? rng.pick(r.team), { noFlake: run.attempt >= 2 });
    if (!again) return;
    emitRun(again);
    atTime(again.finishedAt + 5 * SECOND, (tf) => onMainDone(again, pr, tf));
  });
}

// ---------------------------------------------------------------------------------------------
// Deploys outside CI: Argo CD for checkout, a release train for search

/** Newest commit on main whose pipeline passed. */
const lastGreen = new Map<Repo, string>();
const ARGO_URL = 'https://argocd.acme.example';

/** Argo CD auto-syncs checkout once the new image is pushed. */
function argoSync(r: Repo, run: Run, at: number, fail?: string): void {
  atTime(at, (t) => {
    run.version ??= bumpVersion(r, run.sha);
    const version = run.version;
    const startedAt = isoS(t);
    const opEnd = t + (fail ? rng.int(150, 320) : rng.int(40, 90)) * SECOND;
    const healthyAt = opEnd + rng.int(30, 110) * SECOND;
    const body = (phase: string, health: string, syncStatus: string, finished: number | null, message: string): Json => ({
      app: 'checkout-prod',
      namespace: 'argocd',
      project: 'shop',
      service: 'checkout',
      env: 'production',
      version,
      images: [`ghcr.io/acme/checkout:${version}`, 'docker.io/bitnami/redis:7.2.4'],
      repository: `${r.url}.git`,
      sources: [{ repoURL: `${r.url}.git`, path: 'deploy/overlays/production', targetRevision: 'main' }],
      revision: run.sha,
      revisions: [],
      destination: { server: 'https://kubernetes.default.svc', namespace: 'checkout' },
      argocdUrl: ARGO_URL,
      initiatedBy: '',
      automated: true,
      startedAt,
      finishedAt: finished === null ? '' : isoS(finished),
      message,
      phase,
      syncStatus,
      health,
    });
    hook('argocd', 'sync-running', t + 2 * SECOND, () => body('Running', 'Healthy', 'OutOfSync', null, 'waiting for healthy state of apps/Deployment/checkout'), {
      liveOnly: true,
    });
    if (fail) {
      hook('argocd', 'sync-failed', opEnd, () => body('Failed', 'Healthy', 'OutOfSync', opEnd, `one or more objects failed to apply, reason: ${fail}`));
      return;
    }
    hook('argocd', 'sync-succeeded', opEnd, () => body('Succeeded', 'Progressing', 'Synced', opEnd, 'successfully synced (all tasks run)'), { liveOnly: true });
    hook('argocd', 'deployed', healthyAt, () => body('Succeeded', 'Healthy', 'Synced', opEnd, 'successfully synced (all tasks run)'));
    atTime(healthyAt, () => recordDeployed(r, version, run.sha));
  });
}

/** Search ships through a deploy workflow: the weekday release train or a manual hotfix deploy. */
function searchDeploy(t: number, by: Person, sha: string, description?: string): void {
  githubDeployment(SEARCH, {
    start: t,
    end: t + rng.int(4, 9) * MINUTE,
    sha,
    ref: 'main',
    version: bumpVersion(SEARCH, sha),
    creator: by,
    ok: true,
    logUrl: `${SEARCH.url}/actions/workflows/deploy.yml`,
    description,
  });
}
function scheduleTrains(): void {
  for (let day = histFrom; day <= dayStart(now0) + DAY; day += DAY) {
    if (isWeekend(day)) continue;
    atTime(hm(day, 10) + rng.int(0, 20) * MINUTE, (t) => {
      const sha = lastGreen.get(SEARCH);
      if (sha && sha !== SEARCH.lastDeployedSha) searchDeploy(t, TRAIN_BOT, sha, 'Release train');
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Feature flags

type FlagProvider = 'launchdarkly' | 'unleash' | 'flagsmith';
interface Flag {
  provider: FlagProvider;
  key: string;
  name: string;
  service: string;
  on: boolean;
  id: number;
  version: number;
  rollout: number;
  strategyId: string;
  created: number;
  scripted: boolean;
}
type FlagChange = 'on' | 'off' | 'toggle' | 'rollout' | 'rules';
let flagSeq = 0;
function mkFlag(provider: FlagProvider, key: string, name: string, service: string, on: boolean, extra: { rollout?: number; scripted?: boolean } = {}): Flag {
  return {
    provider,
    key,
    name,
    service,
    on,
    id: 7100 + ++flagSeq * 7,
    version: rng.int(3, 40),
    rollout: extra.rollout ?? 100,
    strategyId: uuid(),
    created: histFrom - rng.int(20, 400) * DAY,
    scripted: extra.scripted === true,
  };
}
const FLAGS: Flag[] = [
  mkFlag('launchdarkly', 'checkout.redis-coupon-cache', 'Redis coupon cache', 'checkout', false, { scripted: true }),
  mkFlag('launchdarkly', 'checkout.express-pay', 'Express pay', 'checkout', true),
  mkFlag('launchdarkly', 'checkout.address-autocomplete', 'Address autocomplete', 'checkout', false),
  mkFlag('launchdarkly', 'payments.3ds-v2-challenge', '3-D Secure 2 challenge flow', 'payments', true, { rollout: 50 }),
  mkFlag('launchdarkly', 'payments.retry-soft-declines', 'Retry soft declines', 'payments', true),
  mkFlag('launchdarkly', 'payments.paypal-vault', 'PayPal vault', 'payments', false),
  mkFlag('unleash', 'search.semantic-rerank', 'Semantic re-ranking', 'search', false),
  mkFlag('unleash', 'search.typo-tolerance-v2', 'Typo tolerance v2', 'search', true),
  mkFlag('unleash', 'worker.parallel-exports', 'Parallel exports', 'worker', true),
  mkFlag('unleash', 'worker.email-batching', 'Email batching', 'worker', false),
  mkFlag('flagsmith', 'home_carousel_v2', 'Home carousel v2', 'shop-frontend', false, { scripted: true }),
  mkFlag('flagsmith', 'sticky_add_to_cart', 'Sticky add to cart', 'shop-frontend', true),
  mkFlag('flagsmith', 'reviews_summary', 'Reviews summary', 'shop-frontend', false),
  mkFlag('flagsmith', 'free_shipping_banner', 'Free shipping banner', 'shop-frontend', true),
];
const flagByKey = (key: string): Flag => FLAGS.find((f) => f.key === key)!;
const LD_ACCOUNT = rng.hex(24);
const LD_MEMBER_IDS = new Map<string, string>();
const ldMember = (p: Person): Json => {
  if (!LD_MEMBER_IDS.has(p.key)) LD_MEMBER_IDS.set(p.key, rng.hex(24));
  const id = LD_MEMBER_IDS.get(p.key)!;
  const [firstName, ...rest] = p.name.split(' ');
  return { _links: { parent: { href: '/api/v2/members', type: 'application/json' }, self: { href: `/api/v2/members/${id}`, type: 'application/json' } }, _id: id, email: p.email, firstName, lastName: rest.join(' ') };
};
function ldVersion(f: Flag, on: boolean, version: number, rollout: number): Json {
  const variations = [
    { _id: `${f.id}-on`, value: true },
    { _id: `${f.id}-off`, value: false },
  ];
  const fallthrough = rollout >= 100 ? { variation: 0 } : { rollout: { variations: [{ variation: 0, weight: rollout * 1000 }, { variation: 1, weight: (100 - rollout) * 1000 }] } };
  return {
    key: f.key,
    name: f.name,
    kind: 'boolean',
    tags: [`service:${f.service}`, `team:${f.service === 'shop-frontend' ? 'storefront' : f.service === 'search' ? 'search' : 'payments'}`],
    creationDate: f.created,
    variations,
    environments: {
      production: { on, archived: false, version, fallthrough, offVariation: 1, rules: [], targets: [] },
      staging: { on: true, archived: false, version: version + 3, fallthrough: { variation: 0 }, offVariation: 1, rules: [], targets: [] },
    },
  };
}
const LD_ACTION: Record<string, [string, string]> = {
  rollout: ['updateFallthrough', 'changed the default rule of the flag'],
  rules: ['updateRules', 'changed the targeting rules of the flag'],
};
function ldPayload(f: Flag, t: number, by: Person, change: FlagChange, prevOn: boolean, prevVersion: number, prevRollout: number): Json {
  const id = rng.hex(24);
  const resource = `proj/default:env/production:flag/${f.key}`;
  const site = `/default/production/features/${f.key}`;
  const [action, titleVerb] = LD_ACTION[change] ?? ['updateOn', f.on ? 'turned on the flag' : 'turned off the flag'];
  const flagLink = `[${f.name}](https://app.launchdarkly.com${site})`;
  return {
    _links: {
      canonical: { href: `/api/v2/flags/default/${f.key}`, type: 'application/json' },
      parent: { href: '/api/v2/auditlog', type: 'application/json' },
      self: { href: `/api/v2/auditlog/${id}`, type: 'application/json' },
      site: { href: site, type: 'text/html' },
    },
    _id: id,
    _accountId: LD_ACCOUNT,
    date: t,
    accesses: [{ action, resource }],
    kind: 'flag',
    name: f.name,
    description: change === 'rollout' ? `- Changed the default rule to serve **true** to ${f.rollout}% of users` : action === 'updateOn' ? `- ${titleVerb.replace(' the flag', '')}` : '- Updated targeting rules',
    shortDescription: '',
    member: ldMember(by),
    titleVerb,
    title: `${by.name} ${titleVerb} ${flagLink} in \`Production\``,
    target: { _links: { canonical: { href: `/api/v2/flags/default/${f.key}`, type: 'application/json' } }, name: f.name, resources: [resource] },
    currentVersion: ldVersion(f, f.on, f.version, f.rollout),
    previousVersion: ldVersion(f, prevOn, prevVersion, prevRollout),
  };
}
let unleashSeq = 18_400;
function unleashPayload(f: Flag, t: number, by: Person, change: FlagChange, prevRollout: number): Json {
  const strategy = (rollout: number): Json => ({
    id: f.strategyId,
    name: 'flexibleRollout',
    title: null,
    disabled: false,
    parameters: { rollout: String(rollout), stickiness: 'default', groupId: f.key },
    constraints: [],
    variants: [],
    segments: [],
    sortOrder: 0,
  });
  const strategyChange = change === 'rollout' || change === 'rules';
  return {
    id: ++unleashSeq,
    type: strategyChange ? 'feature-strategy-update' : f.on ? 'feature-environment-enabled' : 'feature-environment-disabled',
    createdBy: by.email,
    createdByUserId: by.id % 1000,
    createdAt: iso(t),
    data: strategyChange ? strategy(f.rollout) : null,
    preData: strategyChange ? strategy(prevRollout) : null,
    featureName: f.key,
    project: 'default',
    environment: 'production',
    tags: [{ type: 'simple', value: `service:${f.service}` }],
  };
}
function flagsmithPayload(f: Flag, t: number, by: Person, prevOn: boolean): Json {
  const state = (enabled: boolean): Json => ({
    enabled,
    environment: { id: 4021, name: 'Production' },
    feature: {
      id: f.id,
      name: f.key,
      type: 'STANDARD',
      description: f.name,
      created_date: iso(f.created),
      default_enabled: false,
      initial_value: null,
      project: { id: 1187, name: 'shop-frontend' },
    },
    feature_segment: null,
    feature_state_value: null,
    identity: null,
    identity_identifier: null,
  });
  return { data: { changed_by: by.name, new_state: state(f.on), previous_state: state(prevOn), timestamp: iso(t) }, event_type: 'FLAG_UPDATED' };
}
/** Schedules a flag change; the flag's state is updated when the change is sent. */
function flagChange(f: Flag, t: number, by: Person, change: FlagChange): void {
  const event = f.provider === 'launchdarkly' ? 'flag' : f.provider === 'unleash' ? 'feature' : 'FLAG_UPDATED';
  hook(f.provider, event, t, () => {
    const prevOn = f.on;
    const prevVersion = f.version;
    const prevRollout = f.rollout;
    if (change === 'on') f.on = true;
    else if (change === 'off') f.on = false;
    else if (change === 'toggle') f.on = !f.on;
    else if (change === 'rollout') f.rollout = f.rollout >= 100 ? rng.pick([10, 25, 50]) : Math.min(100, f.rollout + rng.pick([15, 25, 50]));
    f.version++;
    if (f.provider === 'launchdarkly') return ldPayload(f, t, by, change, prevOn, prevVersion, prevRollout);
    if (f.provider === 'unleash') return unleashPayload(f, t, by, change, prevRollout);
    return flagsmithPayload(f, t, by, prevOn);
  });
}
const FLAG_OWNERS: Record<string, Person[]> = {
  checkout: [P.marcus, P.priya, P.amara],
  payments: [P.priya, P.lukas, P.marcus],
  search: [P.jonas, P.elena],
  worker: [P.tom, P.dana, P.lukas],
  'shop-frontend': [P.elena, P.sofia, P.kenji],
};
function randomFlagChange(t: number): void {
  const f = rng.pick(FLAGS.filter((x) => !x.scripted));
  const roll = rng.next();
  const change: FlagChange = f.provider === 'flagsmith' || roll < 0.6 ? 'toggle' : roll < 0.85 ? 'rollout' : f.provider === 'launchdarkly' ? 'rules' : 'rollout';
  flagChange(f, t, rng.pick(FLAG_OWNERS[f.service]), change);
}
function seedFlags(): void {
  for (let i = 0; i < 36; i++) randomFlagChange(workTime(rng.between(histFrom, now0 - HOUR)));
}

// ---------------------------------------------------------------------------------------------
// Scripted stories. Each repo gets a quiet window around its story so background merges stay out.

function scenarios(): void {
  // shop-frontend: a price-formatting change breaks main; a follow-up PR fixes the JPY rounding.
  const d1 = weekday(9);
  FE.quiet.push([hm(d1, 12, 45), hm(d1, 14, 30)]);
  openPr({
    repo: FE,
    scripted: true,
    at: hm(d1, 10, 40),
    title: 'Switch price formatting to Intl.NumberFormat',
    author: P.kenji,
    labels: ['enhancement'],
    reviewer: P.elena,
    reviewAt: hm(d1, 12, 50),
    mergeAt: hm(d1, 13, 5),
    breaksMain: 'rounds JPY to whole yen',
  });
  openPr({
    repo: FE,
    scripted: true,
    at: hm(d1, 13, 30),
    title: 'Round zero-decimal currencies after Intl formatting',
    author: P.tom,
    labels: ['bug'],
    firstCommitAgo: 14 * MINUTE,
    reviewer: P.kenji,
    reviewAt: hm(d1, 13, 55),
    mergeAt: hm(d1, 14, 2),
    fixesMain: true,
  });

  // payments: the Helm upgrade times out; priya re-runs the deploy job.
  const d4 = weekday(12);
  PAYMENTS.quiet.push([hm(d4, 14), hm(d4, 16)]);
  openPr({
    repo: PAYMENTS,
    scripted: true,
    at: hm(d4, 9, 40),
    title: 'Pool connections to the PayPal API',
    author: P.lukas,
    reviewer: P.priya,
    reviewAt: hm(d4, 14, 5),
    mergeAt: hm(d4, 14, 20),
    deployFail: 'Error: UPGRADE FAILED: timed out waiting for the condition',
    retry: { after: 35 * MINUTE, by: P.priya },
  });

  // checkout: Argo CD refuses a manifest over the namespace's memory limit; a second PR lowers it.
  const d5 = weekday(6);
  CHECKOUT.quiet.push([hm(d5, 10), hm(d5, 13)]);
  openPr({
    repo: CHECKOUT,
    scripted: true,
    at: hm(d5, 8, 45),
    title: 'Raise checkout memory request to 2Gi',
    author: P.amara,
    reviewer: P.marcus,
    reviewAt: hm(d5, 10, 20),
    mergeAt: hm(d5, 10, 30),
    argoFail:
      'admission webhook "validation.gatekeeper.sh" denied the request: [container-max-memory] container <checkout> memory request <2Gi> is higher than the maximum allowed of <1536Mi>',
  });
  openPr({
    repo: CHECKOUT,
    scripted: true,
    at: hm(d5, 11, 20),
    title: 'Lower checkout memory request to 1536Mi',
    author: P.priya,
    labels: ['bug'],
    firstCommitAgo: 12 * MINUTE,
    reviewer: P.marcus,
    reviewAt: hm(d5, 11, 45),
    mergeAt: hm(d5, 11, 50),
  });

  // shop-frontend: the new home carousel ships behind a Flagsmith flag, is switched off and rolled back.
  const d6 = weekday(4);
  const p6 = prevWeekday(d6);
  FE.quiet.push([hm(d6, 7, 30), hm(d6, 13, 30)]);
  openPr({
    repo: FE,
    scripted: true,
    at: hm(p6, 16),
    title: 'Add newsletter signup to the footer',
    author: P.kenji,
    reviewer: P.tom,
    reviewAt: hm(d6, 7, 45),
    mergeAt: hm(d6, 7, 55),
  });
  openPr({
    repo: FE,
    scripted: true,
    at: hm(p6, 14),
    title: 'New home page carousel behind home_carousel_v2',
    author: P.sofia,
    labels: ['enhancement'],
    reviewer: P.elena,
    reviewAt: hm(d6, 8, 40),
    mergeAt: hm(d6, 8, 50),
  });
  const carousel = flagByKey('home_carousel_v2');
  flagChange(carousel, hm(d6, 9, 30), P.elena, 'on');
  flagChange(carousel, hm(d6, 11, 5), P.elena, 'off');
  atTime(hm(d6, 11, 42), (t) => {
    const target = FE.deployed[FE.deployed.length - 2];
    if (!target) {
      problem('carousel story: no earlier shop-frontend deploy to roll back to');
      return;
    }
    githubDeployment(FE, {
      start: t,
      end: t + rng.int(110, 160) * SECOND,
      sha: target.sha,
      ref: target.sha,
      version: target.version,
      creator: P.elena,
      ok: true,
      logUrl: `${FE.url}/actions/workflows/rollback.yml`,
      description: `Roll back to ${target.version}`,
    });
  });
  openPr({
    repo: FE,
    scripted: true,
    at: hm(d6, 12, 25),
    title: 'Fix carousel layout shift on Safari',
    author: P.sofia,
    labels: ['bug'],
    firstCommitAgo: 35 * MINUTE,
    reviewer: P.kenji,
    reviewAt: hm(d6, 12, 58),
    mergeAt: hm(d6, 13, 10),
  });
  flagChange(carousel, hm(d6, 15, 30), P.sofia, 'on');

  // search: the release train ships BM25F ranking; a hotfix restores the title boost the same morning.
  const d7 = weekday(2);
  const p7 = prevWeekday(d7);
  SEARCH.quiet.push([hm(d7, 10, 30), hm(d7, 12, 30)]);
  openPr({
    repo: SEARCH,
    scripted: true,
    at: hm(p7, 9, 30),
    title: 'Switch ranking to BM25F',
    author: P.jonas,
    labels: ['enhancement'],
    reviewer: P.elena,
    reviewAt: hm(p7, 15),
    mergeAt: hm(p7, 15, 10),
  });
  openPr({
    repo: SEARCH,
    scripted: true,
    at: hm(d7, 11, 10),
    title: 'Restore title boost in BM25F scoring',
    author: P.jonas,
    labels: ['hotfix'],
    firstCommitAgo: 18 * MINUTE,
    reviewer: P.kenji,
    reviewAt: hm(d7, 11, 30),
    mergeAt: hm(d7, 11, 35),
    onMainGreen: (t, sha) => searchDeploy(Math.max(hm(d7, 11, 40), t + MINUTE), P.jonas, sha, 'Hotfix: restore the title boost'),
  });

  // worker: the GitLab deploy job exceeds its progress deadline and is retried.
  const d8 = weekday(8);
  WORKER.quiet.push([hm(d8, 14, 30), hm(d8, 16, 30)]);
  openPr({
    repo: WORKER,
    scripted: true,
    at: hm(d8, 9, 15),
    title: 'Move invoice PDF rendering to a dedicated queue',
    author: P.tom,
    reviewer: P.dana,
    reviewAt: hm(d8, 14, 45),
    mergeAt: hm(d8, 15),
    deployFail: 'error: deployment "worker" exceeded its progress deadline',
    retry: { after: 25 * MINUTE, by: P.tom },
  });

  // checkout: kept quiet around now for the incident (see incident()).
  CHECKOUT.quiet.push([now0 - 3 * HOUR, now0 + 2 * HOUR]);
}

/** Right now: a Redis coupon cache ships to checkout, its flag goes on and the error rate climbs. */
function incident(tEnd: number): void {
  openPr({
    repo: CHECKOUT,
    scripted: true,
    at: tEnd - 4.5 * HOUR,
    title: 'Cache coupon lookups in Redis',
    author: P.marcus,
    labels: ['enhancement'],
    firstCommitAgo: 26 * HOUR,
    reviewer: P.priya,
    reviewAt: tEnd - 70 * MINUTE,
    mergeAt: tEnd - 55 * MINUTE,
    mergedBy: P.marcus,
  });
  flagChange(flagByKey('checkout.redis-coupon-cache'), tEnd - 15 * MINUTE, P.marcus, 'on');
}

// ---------------------------------------------------------------------------------------------
// Background activity

function randomPrSpec(r: Repo, at: number): PrSpec {
  if (rng.chance(0.1)) return { repo: r, at, title: nextDepTitle(r), author: RENOVATE, labels: ['dependencies'] };
  const roll = rng.next();
  return {
    repo: r,
    at,
    title: nextTitle(r),
    author: rng.pick(r.team),
    labels: roll < 0.15 ? ['bug'] : roll < 0.35 ? ['enhancement'] : [],
    closeUnmerged: mode !== 'live' && rng.chance(0.05),
  };
}
function background(): void {
  for (let day = histFrom; day <= dayStart(now0); day += DAY) {
    for (const r of REPOS) {
      const n = isWeekend(day) ? (rng.chance(0.25) ? 1 : 0) : rng.poisson(r.prsPerDay);
      for (let i = 0; i < n; i++) {
        const at = day + 8 * HOUR + rng.between(0, 9.5 * HOUR);
        if (at >= now0 - 10 * MINUTE || inQuiet(r, at)) continue;
        openPr(randomPrSpec(r, at));
      }
    }
  }
}

const LIVE_ORDER: Repo[] = [FE, PAYMENTS, SEARCH, WORKER, CHECKOUT];
let liveIdx = 0;
function liveTick(): void {
  const t = Date.now();
  for (let i = 0; i < LIVE_ORDER.length; i++) {
    const r = LIVE_ORDER[liveIdx++ % LIVE_ORDER.length];
    if (inQuiet(r, t)) continue;
    const pr = openPr(randomPrSpec(r, t + 2 * MINUTE));
    log(`live: ${r.name} PR "${pr.title}" by ${pr.author.login}`);
    break;
  }
  if (rng.chance(0.2)) randomFlagChange(t + rng.int(5, 60) * SECOND);
}

// ---------------------------------------------------------------------------------------------
// Jenkins over OpenTelemetry: the payments end-to-end job (a scheduled Jenkins pipeline) exported by
// the Jenkins OpenTelemetry plugin with its default attributes. No webhook: Opsvorn reads the runs from the
// spans. The repository only appears on the checkout step, as with the real plugin.

const jenkinsRng = new Random(seeded(0x0717));

function otlpValue(v: unknown): Json {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(otlpValue) } };
  return { stringValue: String(v) };
}
const unixNano = (ms: number): string => (BigInt(Math.round(ms)) * 1_000_000n).toString();

/** One build of payments/e2e-scheduled; `unstable` builds have failing end-to-end tests. */
function jenkinsBuild(number: number, start: number, unstable: boolean): Json[] {
  const r = jenkinsRng;
  const traceId = r.hex(32);
  const out: Json[] = [];
  let stepId = 0;
  const span = (o: { parent?: string; name: string; kind?: number; start: number; end: number; attrs?: Json; error?: string }): string => {
    const spanId = r.hex(16);
    out.push({
      traceId,
      spanId,
      parentSpanId: o.parent ?? '',
      name: o.name,
      kind: o.kind ?? 1,
      startTimeUnixNano: unixNano(o.start),
      endTimeUnixNano: unixNano(o.end),
      attributes: Object.entries(o.attrs ?? {}).map(([key, v]) => ({ key, value: otlpValue(v) })),
      status: o.error ? { code: 2, message: o.error } : { code: 0 },
    });
    return spanId;
  };
  const step = (type: string, name: string, result?: string): Json => ({
    'jenkins.pipeline.step.id': String(++stepId),
    'jenkins.pipeline.step.type': type,
    'jenkins.pipeline.step.name': name,
    ...(result ? { 'jenkins.pipeline.step.result': result } : {}),
    'ci.pipeline.run.user': 'SYSTEM',
  });
  // Stage durations: checkout, provision, tests, teardown.
  const took = [r.int(4, 9), r.int(80, 140), r.int(460, 720), r.int(20, 45)].map((x) => x * SECOND);
  const url = `https://jenkins.acme.example/job/payments/job/e2e-scheduled/${number}/`;
  const total = took.reduce((a, b) => a + b, 0) + 25 * SECOND;
  const root = span({
    name: 'BUILD payments/e2e-scheduled',
    kind: 2,
    start,
    end: start + total,
    error: unstable ? 'UNSTABLE' : undefined,
    attrs: {
      'ci.pipeline.id': 'payments/e2e-scheduled',
      'ci.pipeline.name': 'payments » e2e-scheduled',
      'ci.pipeline.type': 'workflow',
      'ci.pipeline.run.number': number,
      'ci.pipeline.run.url': url,
      'ci.pipeline.run.cause': ['TimerTriggerCause'],
      'ci.pipeline.run.result': unstable ? 'UNSTABLE' : 'SUCCESS',
    },
  });
  span({ parent: root, name: 'Phase: Start', start, end: start + 2 * SECOND });
  const run = span({ parent: root, name: 'Phase: Run', start: start + 2 * SECOND, end: start + total - 3 * SECOND });
  let t = start + 2 * SECOND;
  span({ parent: run, name: 'Agent Allocation', start: t, end: t + 6 * SECOND, attrs: step('node', 'agent.allocate') });
  t += 6 * SECOND;
  const agent = span({
    parent: run,
    name: 'Agent',
    start: t,
    end: start + total - 4 * SECOND,
    attrs: { ...step('node', 'agent'), 'jenkins.pipeline.step.agent.label': 'linux-e2e' },
  });
  const stage = (name: string, ms: number, steps: Array<[type: string, name: string, result: string]>, result = 'SUCCESS', error?: string): void => {
    const s = span({ parent: agent, name: `Stage: ${name}`, start: t, end: t + ms, error, attrs: step('stage', name, result) });
    let at = t + SECOND;
    const each = (ms - 2 * SECOND) / steps.length;
    for (const [type, stepName, stepResult] of steps) {
      span({ parent: s, name: stepName, start: at, end: at + each, attrs: step(type, stepName, stepResult) });
      at += each;
    }
    t += ms;
  };
  // The checkout step: legacy git attributes, the repository path on its host.
  const scm = span({ parent: agent, name: 'Stage: Declarative: Checkout SCM', start: t, end: t + took[0]!, attrs: step('stage', 'Declarative: Checkout SCM', 'SUCCESS') });
  span({
    parent: scm,
    name: 'checkout: github.com/acme/payments',
    kind: 3,
    start: t + SECOND,
    end: t + took[0]! - SECOND,
    attrs: {
      ...step('checkout', 'General SCM'),
      'rpc.service': 'git',
      'server.address': 'github.com',
      'url.full': 'https://github.com/acme/payments.git',
      'git.repository': 'acme/payments',
      'git.branch': 'main',
    },
  });
  t += took[0]!;
  stage('Provision', took[1]!, [
    ['sh', 'Shell Script', 'SUCCESS'],
    ['sh', 'Shell Script', 'SUCCESS'],
  ]);
  stage(
    'E2E tests',
    took[2]!,
    [
      ['sh', 'Shell Script', 'SUCCESS'],
      ['junit', 'Archive JUnit-formatted test results', unstable ? 'UNSTABLE' : 'SUCCESS'],
    ],
    unstable ? 'UNSTABLE' : 'SUCCESS',
    unstable ? '2 of 148 end-to-end tests failed (refund flow)' : undefined,
  );
  stage('Teardown', took[3]!, [['sh', 'Shell Script', 'SUCCESS']]);
  span({ parent: root, name: 'Phase: Finalise', start: start + total - 3 * SECOND, end: start + total });
  return out;
}

/** Exports the last day of scheduled end-to-end builds (every six hours) and reads them as pipeline runs. */
async function jenkinsOverOtel(now: number): Promise<string> {
  const spans: Json[] = [];
  const builds = [
    { number: 412, ago: 20 * HOUR, unstable: false },
    { number: 413, ago: 14 * HOUR, unstable: false },
    { number: 414, ago: 8 * HOUR, unstable: true },
    { number: 415, ago: 2 * HOUR, unstable: false },
  ];
  for (const b of builds) spans.push(...jenkinsBuild(b.number, Math.floor((now - b.ago) / SECOND) * SECOND, b.unstable));
  const body = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'jenkins' } },
            { key: 'service.namespace', value: { stringValue: 'jenkins' } },
          ],
        },
        scopeSpans: [{ scope: { name: 'io.jenkins.opentelemetry' }, spans }],
      },
    ],
  };
  const res = await app.inject({
    method: 'POST',
    url: '/v1/traces',
    headers: { 'x-opsvorn-key': ingestToken, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });
  if (res.statusCode !== 200) throw new Error(`OTLP traces -> HTTP ${res.statusCode}: ${res.body.slice(0, 200)}`);
  const scanned = await scanOtelCi(ctx, { lagMs: 0 });
  if (scanned.runs !== builds.length) problem(`Jenkins over OpenTelemetry: read ${scanned.runs} of ${builds.length} runs (${scanned.skipped} skipped)`);
  return `${spans.length} Jenkins spans exported over OTLP, ${scanned.runs} pipeline runs read from them`;
}

// ---------------------------------------------------------------------------------------------
// Seeding: the team, on-call, service catalog, ingest key and webhook integrations

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

const TIMEZONES: Record<string, string> = {
  priya: 'America/Chicago',
  marcus: 'America/Los_Angeles',
  elena: 'Europe/Berlin',
  tom: 'Europe/London',
  jonas: 'Europe/Berlin',
  sofia: 'Europe/Madrid',
  kenji: 'Asia/Tokyo',
  amara: 'Africa/Lagos',
  lukas: 'Europe/Prague',
};
/** On-call service of each deployed service (the service definitions link them). */
const ONCALL: Record<string, string> = { 'shop-frontend': 'storefront', checkout: 'checkout', payments: 'payments', search: 'search', worker: 'platform' };
const oncallIds = new Map<string, string>();

async function seedTeam(): Promise<void> {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: P.dana.name, email: P.dana.email, password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body.slice(0, 300)}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0];
  const users: Record<string, Json> = { dana: await api('GET', '/auth/me') };
  for (const [key, timezone] of Object.entries(TIMEZONES)) {
    const p = P[key];
    users[key] = (await api<Json>('POST', '/users', { name: p.name, email: p.email, role: 'responder', timezone, password: PASSWORD })).user;
  }
  for (const [key, user] of Object.entries(users)) {
    // No SMTP server here: page people through the local webhook sink instead of email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api<Json>('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${hookUrl}/${key}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const today = dayStart(now0);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * HOUR;
  if (monday > now0) monday -= 7 * DAY;
  const rota = (name: string, description: string, timezone: string, rotationType: 'daily' | 'weekly', startAt: number, people: string[]) =>
    api<Json>('POST', '/schedules', {
      name,
      description,
      timezone,
      layers: [
        {
          name: rotationType === 'daily' ? 'Daily rotation' : 'Weekly rotation',
          rotationType,
          shiftLength: 1,
          startAt: iso(startAt),
          participants: people.map((k) => users[k].id),
        },
      ],
    });
  const paymentsRota = await rota('Payments primary', 'Daily rotation for the payments and checkout team.', 'America/Chicago', 'daily', today - 3 * DAY, ['priya', 'marcus']);
  const storefrontRota = await rota('Storefront primary', 'Weekly rotation, hands off Mondays at 09:00 UTC.', 'Europe/Berlin', 'weekly', monday, ['elena', 'tom']);
  const searchRota = await rota('Search primary', 'Weekly rotation for search and discovery.', 'Europe/Berlin', 'weekly', monday, ['jonas', 'elena']);
  const platformRota = await rota('Platform primary', 'Weekly rotation for the workers and shared infrastructure.', 'America/New_York', 'weekly', monday, ['dana', 'tom', 'jonas']);

  type Step = { delayMinutes: number; targets: Array<{ type: 'schedule' | 'user'; id: string }> };
  const policy = (name: string, repeat: number, steps: Step[]) => api<Json>('POST', '/escalation-policies', { name, repeat, steps });
  const paymentsPolicy = await policy('Payments critical', 2, [
    { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsRota.id }] },
    { delayMinutes: 10, targets: [{ type: 'user', id: users.dana.id }] },
  ]);
  const storefrontPolicy = await policy('Storefront', 1, [
    { delayMinutes: 10, targets: [{ type: 'schedule', id: storefrontRota.id }] },
    { delayMinutes: 15, targets: [{ type: 'user', id: users.dana.id }] },
  ]);
  const searchPolicy = await policy('Search', 1, [{ delayMinutes: 15, targets: [{ type: 'schedule', id: searchRota.id }] }]);
  const platformPolicy = await policy('Platform default', 2, [
    { delayMinutes: 10, targets: [{ type: 'schedule', id: platformRota.id }] },
    { delayMinutes: 15, targets: [{ type: 'user', id: users.dana.id }] },
  ]);
  const service = async (name: string, description: string, p: Json): Promise<void> => {
    const row = await api<Json>('POST', '/services', { name, description, escalationPolicyId: p.id });
    oncallIds.set(name, String(row.id));
  };
  await service('checkout', 'Cart, coupons and checkout.', paymentsPolicy);
  await service('payments', 'Card processing and payment provider integrations.', paymentsPolicy);
  await service('storefront', 'The shop frontend.', storefrontPolicy);
  await service('search', 'Product search and indexing.', searchPolicy);
  await service('platform', 'Background workers and shared infrastructure.', platformPolicy);

  // Datadog service definitions (v2.2) link each repository to its service, team and on-call service.
  const yaml = REPOS.map(
    (r) => `
schema-version: v2.2
dd-service: ${r.name}
display-name: ${r.displayName}
team: ${r.ownerTeam}
tier: ${r.tier === '1' ? 'critical' : 'high'}
lifecycle: production
description: ${JSON.stringify(r.description)}
contacts:
  - type: email
    contact: ${r.ownerTeam}@acme.example
links:
  - name: Source
    type: repo
    provider: ${r.kind === 'gitlab' ? 'gitlab' : 'github'}
    url: ${r.url}
  - name: Runbook
    type: runbook
    url: https://wiki.acme.example/runbooks/${r.name}
tags:
  - lang:${r.lang}
extensions:
  opsvorn/oncall-service: ${ONCALL[r.name]}
`,
  ).join('---\n');
  const imported = await api<Json>('POST', '/service-definitions/import', { yaml });
  if (imported.errors.length) throw new Error(`service definitions: ${JSON.stringify(imported.errors)}`);

  ingestToken = String((await api<Json>('POST', '/ingest-keys', { name: 'CI test uploads' })).token);
}

const INTEGRATIONS: Array<{ provider: Provider; name: string; secret?: string }> = [
  { provider: 'github', name: 'GitHub (acme org)' },
  { provider: 'gitlab', name: 'GitLab (acme/worker)' },
  { provider: 'circleci', name: 'CircleCI (acme)' },
  { provider: 'argocd', name: 'Argo CD (prod cluster)' },
  // LaunchDarkly generates the signing secret itself; it is pasted into Opsvorn.
  { provider: 'launchdarkly', name: 'LaunchDarkly (production)', secret: 'ld-signing-secret-acme-2026' },
  { provider: 'unleash', name: 'Unleash' },
  { provider: 'flagsmith', name: 'Flagsmith (shop-frontend)' },
];
async function seedIntegrations(): Promise<void> {
  for (const i of INTEGRATIONS) {
    const res = await api<Json>('POST', '/devtools/integrations', { provider: i.provider, name: i.name, ...(i.secret ? { secret: i.secret } : {}) });
    const webhookUrl = String(res.webhookUrl);
    const token = webhookUrl.split('/').pop() ?? '';
    const row = await findByToken(ctx, i.provider, token);
    if (!row) throw new Error(`${i.provider}: the webhook URL token does not resolve`);
    hooks.set(i.provider, { row, secret: res.secret ?? i.secret ?? null, url: `http://127.0.0.1:${port}${new URL(webhookUrl).pathname}`, webhookUrl });
  }
}

// ---------------------------------------------------------------------------------------------
// Run

const fmtDuration = (ms: number | null | undefined): string => {
  if (ms === null || ms === undefined) return 'n/a';
  if (ms < HOUR) return `${Math.round(ms / MINUTE)} min`;
  if (ms < 2 * DAY) return `${(ms / HOUR).toFixed(1)} h`;
  return `${(ms / DAY).toFixed(1)} d`;
};

try {
  await seedTeam();
  await seedIntegrations();
  log('team, on-call, service definitions, ingest key and 7 webhook integrations created');
  scenarios();
  background();
  scheduleTrains();
  seedFlags();
  log(`replaying 60 days of history (${heap.length} scheduled tasks to start with; CI for the last ${Math.round((now0 - ciFrom) / DAY)} days)`);
  await drain(now0);
  incident(Date.now());
  await drain(Date.now());
  log(`replayed ${drained} tasks`);
  log(await jenkinsOverOtel(Date.now()));
  let finalized = 0;
  for (let i = 0; i < 200; i++) {
    const n = await finalizeCiRuns(ctx);
    finalized += n;
    if (n === 0) break;
  }
  log(`wrote traces and metrics for ${finalized} CI pipeline runs`);
} catch (err) {
  console.error(`Could not seed the devtools dev data: ${errorMessage(err)}`);
  if (err instanceof Error && err.stack) console.error(err.stack);
  await opsvorn.close().catch(() => undefined);
  hookServer.close();
  process.exit(1);
}

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use.` : `Could not listen on 127.0.0.1:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  hookServer.close();
  process.exit(1);
}
await opsvorn.start();

// The coupon cache starts timing out: the checkout error-rate alert fires and fails the deploy.
const checkoutService = oncallIds.get('checkout');
if (checkoutService) {
  await api('POST', '/alerts', {
    serviceId: checkoutService,
    summary: 'Checkout error rate above 5%',
    details: 'Error rate 7.8% over the last 5 minutes (threshold 5%). Most errors: RedisCommandTimeoutException in CouponService.lookup.',
    severity: 'critical',
    dedupKey: 'checkout-error-rate',
  }).catch((err: unknown) => problem(`alert: ${errorMessage(err)}`));
}
const alertFailed = await checkDeploymentAlerts(ctx).catch((err: unknown) => {
  problem(`deployment alert check: ${errorMessage(err)}`);
  return 0;
});

mode = 'live';
let pumping = false;
const pump = setInterval(() => {
  if (pumping) return;
  pumping = true;
  drain(Date.now())
    .catch((err: unknown) => problem(`live: ${errorMessage(err)}`))
    .finally(() => {
      pumping = false;
    });
}, SECOND);
const firstTick = setTimeout(liveTick, 15 * SECOND);
const ticker = setInterval(liveTick, 2 * MINUTE);

const baseUrl = `http://localhost:${port}`;
const dora = await api<Json>('GET', '/devtools/dora').catch(() => null);
const doraLine = dora
  ? `${(dora.deploymentFrequency?.value ?? 0).toFixed(1)} deploys/day, lead time ${fmtDuration(dora.leadTime?.value)}, ` +
    `change failure ${dora.changeFailureRate?.value === null || dora.changeFailureRate?.value === undefined ? 'n/a' : `${Number(dora.changeFailureRate.value).toFixed(1)}%`}, ` +
    `recovery ${fmtDuration(dora.recoveryTime?.value)}${dora.band ? `; overall ${dora.band}` : ''}`
  : 'unavailable';
const gh = hooks.get('github');
console.log(`
  Opsvorn devtools dev server is ready at ${baseUrl}  (seeded in ${elapsed()}s)

  Sign in:     ${P.dana.email} / ${PASSWORD}  (everyone else: <name>@example.com, same password)
  Delivery:    ${baseUrl}/delivery   (DORA, last 30 days: ${doraLine})
  CI:          ${baseUrl}/ci
  Dev tools:   ${baseUrl}/data-sources/devtools
  Incident:    checkout "Cache coupon lookups in Redis" deploy, flag checkout.redis-coupon-cache on, alert fired (${alertFailed} deploy marked failed)

  GitHub webhook:  ${gh?.webhookUrl ?? '?'}
  GitHub secret:   ${gh?.secret ?? '?'}
  Ingest key:      ${ingestToken}  (x-opsvorn-key for ${baseUrl}/intake/v1/ci/junit and the Datadog CI/DORA intake)
  Live:            a new pull request every 2 minutes, occasional flag changes, and the CI and deploys that follow.
`);
const sortedTally = [...tally.entries()].sort((a, b) => a[0].localeCompare(b[0]));
console.log(`  Deliveries: ${sortedTally.map(([k, v]) => `${k}=${v}`).join(', ')}`);
const topIgnored = [...ignored.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
if (topIgnored.length) {
  console.log('  Ignored deliveries (by reason):');
  for (const [k, v] of topIgnored) console.log(`    ${v}× ${k}`);
}
if (problems.length) {
  console.log(`  Problems (${problems.length}):`);
  for (const p of problems.slice(0, 40)) console.log(`    - ${p}`);
}

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  clearInterval(pump);
  clearInterval(ticker);
  clearTimeout(firstTick);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  hookServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
