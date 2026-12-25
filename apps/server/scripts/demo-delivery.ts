// Demo data for /delivery and /ci. `pnpm demo` runs it (through demo-pillars) before Opsvorn listens: a
// month of pull requests, GitHub Actions runs and Argo CD rollouts for the shop's services, recorded
// the way their webhooks would be. The releases come from demo-releases, so the pages agree with
// Errors, Product analytics and the change events. Three rollouts went wrong: api-gateway 3.8.1 never
// became healthy, web-frontend 1.42.0 needed a hotfix the same evening, and search 0.19.4 dropped an
// index, which caused the "Slow search results" incident.
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, or } from 'drizzle-orm';
import { changeEvents, devtoolsIntegrations } from '../src/db/schema';
import type { DevtoolsProduced } from '../src/shared/devtools';
import { ingestPipeline } from '../src/telemetry/devtools/ci';
import { attributeIncident, ingestDeployment } from '../src/telemetry/devtools/deployments';
import { createIntegration, recordDelivery, sourceOf } from '../src/telemetry/devtools/integrations';
import type { JobRecord, PipelineRecord, TestRecord } from '../src/telemetry/devtools/model';
import { ingestPullRequest, ingestPush } from '../src/telemetry/devtools/scm';
import type { DemoSeed } from './demo-kit';
import { demoPull, demoReleases, repoUrl, type DemoPull, type DemoRelease } from './demo-releases';
import { DAY, ENV, HOUR, MINUTE, Random, seeded } from './demo-shop';

const SEC = 1000;
const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');

// ------------------------------------------------------------------ workflows

type Steps = Array<[name: string, seconds: number]>;

interface Suite {
  suite: string;
  file: string;
  tests: string[];
}

interface JobPlan {
  name: string;
  /** Starts when the parallel jobs before it are done, and is skipped when one of them failed. */
  after?: boolean;
  steps: Steps;
  suites?: Suite[];
}

const CHECKOUT_STEPS: Steps = [
  ['Set up job', 2],
  ['Check out code', 3],
];
const NODE: Steps = [...CHECKOUT_STEPS, ['Install dependencies', 37]];
const JAVA: Steps = [...CHECKOUT_STEPS, ['Set up JDK 21', 9]];
const GO: Steps = [...CHECKOUT_STEPS, ['Set up Go', 8]];
const PYTHON: Steps = [...CHECKOUT_STEPS, ['Install dependencies', 22]];
const IMAGE: JobPlan = { name: 'container image', after: true, steps: [...CHECKOUT_STEPS, ['Build image', 71], ['Scan image', 24]] };

const goWorkflow = (suites: Suite[]): JobPlan[] => [
  { name: 'lint', steps: [...GO, ['golangci-lint', 47]] },
  { name: 'test', steps: [...GO, ['go test -race ./...', 96]], suites },
  IMAGE,
];
const pythonWorkflow = (suites: Suite[]): JobPlan[] => [
  { name: 'lint', steps: [...PYTHON, ['ruff check', 4], ['mypy', 44]] },
  { name: 'test', steps: [...PYTHON, ['pytest', 104]], suites },
  IMAGE,
];

const JAVA_TESTS = 'checkout/src/test/java/com/acme/checkout';
const E2E = 'e2e tests';

const CI: Record<string, JobPlan[]> = {
  'web-frontend': [
    { name: 'lint', steps: [...NODE, ['ESLint', 41], ['Type check', 52]] },
    {
      name: 'unit tests',
      steps: [...NODE, ['Vitest', 88]],
      suites: [
        { suite: 'formatPrice', file: 'src/lib/money.test.ts', tests: ['formats whole amounts', 'rounds half up', 'supports currencies without decimals'] },
        { suite: 'CartBadge', file: 'src/cart/CartBadge.test.tsx', tests: ['is hidden for an empty cart', 'caps the count at 99+'] },
        { suite: 'CheckoutButton', file: 'src/cart/CheckoutButton.test.tsx', tests: ['is disabled while the order is submitting', 'shows the total'] },
        { suite: 'mergeCarts', file: 'src/cart/merge.test.ts', tests: ['keeps the newest quantity', 'keeps the server cart when the local cart is empty'] },
      ],
    },
    { name: 'build', steps: [...NODE, ['next build', 64], ['Upload bundle', 6]] },
    {
      name: E2E,
      after: true,
      steps: [
        ['Set up job', 2],
        ['Download bundle', 5],
        ['Install browsers', 31],
        ['Playwright', 174],
      ],
      suites: [
        { suite: 'checkout', file: 'e2e/checkout.spec.ts', tests: ['pays with a saved card', 'pays with a new card', 'applies a coupon', 'asks for an address first'] },
        { suite: 'search', file: 'e2e/search.spec.ts', tests: ['finds a product by name', 'filters by size'] },
        { suite: 'account', file: 'e2e/account.spec.ts', tests: ['signs in and out', 'shows past orders'] },
      ],
    },
  ],
  'shop-backend': [
    { name: 'compile', steps: [...JAVA, ['Gradle compile', 71]] },
    {
      name: 'unit tests',
      steps: [...JAVA, ['Gradle test', 118]],
      suites: [
        { suite: 'PriceCalculatorTest', file: `${JAVA_TESTS}/pricing/PriceCalculatorTest.java`, tests: ['appliesPercentageCoupon', 'appliesFixedCoupon', 'neverGoesBelowZero'] },
        { suite: 'CouponServiceTest', file: `${JAVA_TESTS}/coupons/CouponServiceTest.java`, tests: ['rejectsExpiredCoupon', 'limitsUsesPerCustomer'] },
        { suite: 'OrderMailerTest', file: 'order-worker/src/test/java/com/acme/orders/mail/OrderMailerTest.java', tests: ['includesTheDeliveryWindow', 'retriesWithBackoff'] },
      ],
    },
    {
      name: 'integration tests',
      steps: [...JAVA, ['Start containers', 24], ['Gradle integrationTest', 212]],
      suites: [
        { suite: 'InventoryReservationTest', file: `${JAVA_TESTS}/inventory/InventoryReservationTest.java`, tests: ['concurrentReservationsDoNotOversell', 'releasesExpiredReservations'] },
        { suite: 'CheckoutFlowTest', file: `${JAVA_TESTS}/CheckoutFlowTest.java`, tests: ['placesAnOrder', 'returnsConflictWhenTheCartChanged'] },
      ],
    },
    IMAGE,
  ],
  payments: goWorkflow([
    { suite: 'internal/stripe', file: 'internal/stripe/client_test.go', tests: ['TestChargeSucceeds', 'TestChargeRetriesIdempotentErrors', 'TestChargeDoesNotRetryDeclines'] },
    { suite: 'internal/wallets', file: 'internal/wallets/applepay_test.go', tests: ['TestDecryptsToken', 'TestRejectsExpiredToken'] },
  ]),
  'api-gateway': goWorkflow([
    { suite: 'internal/ratelimit', file: 'internal/ratelimit/keys_test.go', tests: ['TestLimitsPerKey', 'TestResetsEveryMinute'] },
    { suite: 'internal/config', file: 'internal/config/tls_test.go', tests: ['TestReadsCertificate', 'TestReloadsRotatedCertificate'] },
  ]),
  catalog: goWorkflow([
    { suite: 'internal/categories', file: 'internal/categories/cache_test.go', tests: ['TestServesCachedTree', 'TestDropsChangedCategories'] },
    { suite: 'internal/api', file: 'internal/api/variants_test.go', tests: ['TestPaginatesVariants', 'TestRejectsLargePages'] },
  ]),
  search: pythonWorkflow([
    { suite: 'tests.test_ranking', file: 'tests/test_ranking.py', tests: ['test_in_stock_first', 'test_brand_typo', 'test_price_filter'] },
    { suite: 'tests.test_migrations', file: 'tests/test_migrations.py', tests: ['test_upgrade_from_previous', 'test_slugs_are_unique'] },
  ]),
  recommendations: pythonWorkflow([
    { suite: 'tests.test_ranker', file: 'tests/test_ranker.py', tests: ['test_excludes_cart_items', 'test_falls_back_to_bestsellers'] },
    { suite: 'tests.test_cache', file: 'tests/test_cache.py', tests: ['test_warms_on_start', 'test_reloads_new_models'] },
  ]),
};

const RELEASE: JobPlan[] = [
  { name: 'publish image', steps: [...CHECKOUT_STEPS, ['Build image', 74], ['Push to ghcr.io', 18]] },
  {
    name: 'update manifests',
    after: true,
    steps: [
      ['Set up job', 2],
      ['Check out acme/deploy', 3],
      ['Set image tag', 1],
      ['Commit and push', 4],
    ],
  },
];

/** A test that failed. `flaky` passed when the job ran again on the same commit; otherwise the next commit fixed it. */
interface Failure {
  on: 'pull_request' | 'main';
  flaky: boolean;
  job: string;
  suite: string;
  test: string;
  error: string;
}

const savedCard = {
  job: E2E,
  suite: 'checkout',
  test: 'pays with a saved card',
  error: "TimeoutError: locator.click: Timeout 30000ms exceeded.\nwaiting for getByRole('button', { name: 'Pay now' })\n    at e2e/checkout.spec.ts:41:18",
};
const oversell = {
  job: 'integration tests',
  suite: 'InventoryReservationTest',
  test: 'concurrentReservationsDoNotOversell',
  error: 'org.opentest4j.AssertionFailedError: expected: <10> but was: <11>\n\tat com.acme.checkout.inventory.InventoryReservationTest.concurrentReservationsDoNotOversell(InventoryReservationTest.java:88)',
};

const FAILURES: Record<string, Failure> = {
  'web-frontend#2766': { on: 'main', flaky: true, ...savedCard },
  'web-frontend#2788': { on: 'pull_request', flaky: true, ...savedCard },
  // Broke main; #2794 fixed it an hour later.
  'web-frontend#2791': {
    on: 'main',
    flaky: false,
    job: 'unit tests',
    suite: 'mergeCarts',
    test: 'keeps the server cart when the local cart is empty',
    error: 'AssertionError: expected [] to deeply equal [ { sku: "sock-011", quantity: 2 } ]\n    at src/cart/merge.test.ts:27:19',
  },
  'web-frontend#2809': { on: 'main', flaky: true, ...savedCard },
  'web-frontend#2817': { on: 'pull_request', flaky: true, ...savedCard },
  'web-frontend#2824': { on: 'main', flaky: true, ...savedCard },
  'shop-backend#1142': { on: 'main', flaky: true, ...oversell },
  'shop-backend#1187': {
    on: 'pull_request',
    flaky: false,
    job: 'unit tests',
    suite: 'PriceCalculatorTest',
    test: 'neverGoesBelowZero',
    error: 'org.opentest4j.AssertionFailedError: expected: <0> but was: <-450>\n\tat com.acme.checkout.pricing.PriceCalculatorTest.neverGoesBelowZero(PriceCalculatorTest.java:63)',
  },
  'shop-backend#1194': { on: 'pull_request', flaky: false, ...oversell },
  'shop-backend#1201': { on: 'main', flaky: true, ...oversell },
  'payments#409': {
    on: 'pull_request',
    flaky: false,
    job: 'test',
    suite: 'internal/wallets',
    test: 'TestRejectsExpiredToken',
    error: 'applepay_test.go:112: expected ErrExpired, got <nil>',
  },
  'recommendations#88': {
    on: 'pull_request',
    flaky: false,
    job: 'test',
    suite: 'tests.test_ranker',
    test: 'test_falls_back_to_bestsellers',
    error: "AssertionError: assert [] == ['sku-104', 'sku-221', 'sku-009']",
  },
};

interface RunOptions {
  workflow: string;
  plan: JobPlan[];
  repo: string;
  id: string;
  attempt: number;
  at: number;
  sha: string;
  branch: string | null;
  tag: string | null;
  trigger: 'pull_request' | 'push';
  pull: DemoPull;
  failure?: Failure;
}

/** A finished GitHub Actions run: parallel jobs, then the jobs that wait for them. */
function workflowRun(r: Random, o: RunOptions): PipelineRecord {
  const url = `${repoUrl(o.repo)}/actions/runs/${o.id}${o.attempt > 1 ? `/attempts/${o.attempt}` : ''}`;
  const startedAt = o.at + r.int(2, 8) * SEC;
  const jobs: JobRecord[] = [];
  let ready = startedAt;
  let failed = false;
  for (const [i, job] of o.plan.entries()) {
    const externalId = `${o.id}${o.attempt}${String(i + 1).padStart(2, '0')}`;
    const base = { externalId, name: job.name, stage: null, runner: 'ubuntu-latest', url: `${url}/job/${externalId}`, allowFailure: false };
    if (job.after && failed) {
      jobs.push({ ...base, status: 'skipped', queuedAt: null, startedAt: null, finishedAt: null, steps: [], failureReason: null });
      continue;
    }
    const queuedAt = job.after ? ready : startedAt;
    const jobStart = queuedAt + r.int(2, 9) * SEC;
    const broken = o.failure?.job === job.name ? o.failure : undefined;
    let t = jobStart;
    const steps = job.steps.map(([name, seconds], n) => {
      const from = t;
      t += Math.max(1, Math.round(seconds * r.between(0.85, 1.2))) * SEC;
      return { name, number: n + 1, status: broken && n === job.steps.length - 1 ? ('failed' as const) : ('success' as const), startedAt: from, finishedAt: t };
    });
    const tests = job.suites?.flatMap(({ suite, file, tests: names }) =>
      names.map((name): TestRecord => {
        const bad = broken?.suite === suite && broken.test === name;
        const durationMs = job.name === E2E ? (bad ? 30_000 + r.int(200, 900) : r.int(4000, 21_000)) : r.int(3, 900);
        return { suite, name, file, status: bad ? 'failed' : 'passed', durationMs, errorType: bad ? 'failure' : null, error: bad ? broken.error : null };
      }),
    );
    jobs.push({ ...base, status: broken ? 'failed' : 'success', queuedAt, startedAt: jobStart, finishedAt: t, steps, failureReason: broken ? 'failure' : null, tests });
    failed ||= Boolean(broken);
    if (!job.after) ready = Math.max(ready, t);
  }
  return {
    repoUrl: repoUrl(o.repo),
    pipeline: o.workflow,
    runId: o.id,
    attempt: o.attempt,
    number: null,
    branch: o.branch,
    tag: o.tag,
    sha: o.sha,
    trigger: o.trigger,
    status: failed ? 'failed' : 'success',
    queuedAt: o.at,
    startedAt,
    finishedAt: Math.max(...jobs.map((j) => j.finishedAt ?? 0)),
    url,
    author: o.pull.author,
    commitMessage: `${o.pull.title} (#${o.pull.number})`,
    prNumber: o.pull.number,
    defaultBranch: o.branch === 'main',
    jobs,
  };
}

// ------------------------------------------------------------------ the seed

const PODS: Record<string, number> = { 'web-frontend': 3, checkout: 3 };

const squashed = (pull: DemoPull) => `${pull.title} (#${pull.number})`;

export const seed: DemoSeed = async (kit) => {
  const { ctx, start: S } = kit;
  const r = new Random(seeded(0x0de11e7));
  const releases = demoReleases(S);

  // The telemetry and analytics demos announce some of these releases themselves; Argo CD now does.
  await ctx.db
    .delete(changeEvents)
    .where(
      and(
        eq(changeEvents.kind, 'deployment'),
        eq(changeEvents.source, 'argocd'),
        or(...releases.map((x) => and(eq(changeEvents.service, x.service), eq(changeEvents.version, x.version)))),
      ),
    );

  const createdBy = kit.story.people.ada.id;
  const github = (await createIntegration(ctx, { provider: 'github', name: 'acme on GitHub', createdBy })).row;
  const argocd = (await createIntegration(ctx, { provider: 'argocd', name: 'Argo CD (shop-prod)', createdBy })).row;
  const gh = sourceOf(github);
  const cd = sourceOf(argocd);
  const received = { github: [] as Received[], argocd: [] as Received[] };

  // Not released yet: a fix for the Elasticsearch timeouts, and two for the regressions of today's releases.
  const merged = [
    ...releases.flatMap((x) => x.pulls.map((pull) => ({ repo: x.repo, pull }))),
    { repo: 'search', pull: demoPull('search', [612, 'Raise the Elasticsearch client timeout and add a circuit breaker', 'Katherine Johnson', ['search/backends/elastic.py'], 0, 26], S - 21 * HOUR) },
  ];
  const open = [
    { repo: 'web-frontend', pull: demoPull('web-frontend', [2836, 'Guard ProductPrice against variants without a price', 'Grace Hopper', ['src/components/ProductPrice.tsx'], 0, 0.6], S - 24 * MINUTE) },
    { repo: 'shop-backend', pull: demoPull('shop-backend', [1207, 'Handle orders without an active coupon', 'Edsger Dijkstra', [], 0, 1.1], S - 31 * MINUTE) },
  ];

  const runs: PipelineRecord[] = [];
  let lastId = 11_840_300_000;
  const nextId = () => String((lastId += r.int(40_000, 900_000)));
  const run = (o: Omit<RunOptions, 'id' | 'attempt'>) => {
    const id = nextId();
    const first = workflowRun(r, { ...o, id, attempt: 1 });
    runs.push(first);
    if (o.failure?.flaky) runs.push(workflowRun(r, { ...o, id, attempt: 2, at: first.finishedAt! + r.int(4, 14) * MINUTE, failure: undefined }));
  };
  const ci = (repo: string, pull: DemoPull, at: number, sha: string, branch: string, failure?: Failure) =>
    run({ workflow: 'CI', plan: CI[repo]!, repo, at, sha, branch, tag: null, trigger: branch === 'main' ? 'push' : 'pull_request', pull, failure });

  /** Checks when the pull request was opened and on its last commit. */
  const checkPull = (repo: string, pull: DemoPull, lastPush: number) => {
    const failure = FAILURES[`${repo}#${pull.number}`];
    const early = failure?.on === 'pull_request' ? failure : undefined;
    if (early && !early.flaky) ci(repo, pull, pull.openedAt, sha1(`${repo}#${pull.number}:first`), pull.branch, early);
    ci(repo, pull, Math.max(lastPush, pull.openedAt + 40 * SEC), pull.headSha, pull.branch, early?.flaky ? early : undefined);
  };

  const recordPull = async (repo: string, pull: DemoPull, state: 'open' | 'merged') => {
    const mergedAt = state === 'merged' ? pull.mergedAt : null;
    await ingestPullRequest(ctx, gh, {
      repoUrl: repoUrl(repo),
      number: pull.number,
      title: pull.title,
      author: pull.author,
      url: `${repoUrl(repo)}/pull/${pull.number}`,
      state,
      openedAt: pull.openedAt,
      mergedAt,
      closedAt: mergedAt,
      firstCommitAt: pull.firstCommitAt,
      mergeSha: state === 'merged' ? pull.sha : null,
      headSha: pull.headSha,
      headBranch: pull.branch,
      baseBranch: 'main',
      labels: pull.labels,
      commitCount: Math.min(14, 1 + Math.round((pull.mergedAt - pull.firstCommitAt) / (9 * HOUR))),
    });
    received.github.push({ at: mergedAt ?? pull.openedAt, event: `pull_request.${state === 'merged' ? 'closed' : 'opened'}`, produced: { pullRequests: 1 } });
  };

  for (const { repo, pull } of merged) {
    const failure = FAILURES[`${repo}#${pull.number}`];
    checkPull(repo, pull, pull.mergedAt - r.int(14, 50) * MINUTE);
    ci(repo, pull, pull.mergedAt + r.int(3, 9) * SEC, pull.sha, 'main', failure?.on === 'main' ? failure : undefined);
    await ingestPush(ctx, gh, {
      repoUrl: repoUrl(repo),
      branch: 'main',
      tag: null,
      defaultBranch: true,
      pushedAt: pull.mergedAt,
      headSha: pull.sha,
      deleted: false,
      commits: [{ sha: pull.sha, message: squashed(pull), author: pull.author, authoredAt: pull.mergedAt, committedAt: pull.mergedAt, url: `${repoUrl(repo)}/commit/${pull.sha}`, files: pull.files }],
    });
    received.github.push({ at: pull.mergedAt, event: 'push', produced: { commits: 1 } });
    await recordPull(repo, pull, 'merged');
  }
  for (const { repo, pull } of open) {
    checkPull(repo, pull, pull.openedAt);
    await recordPull(repo, pull, 'open');
  }

  // Services released together share a tag: it points at the last commit either of them shipped.
  const built = (x: DemoRelease) =>
    releases
      .filter((y) => y.repo === x.repo && y.version === x.version)
      .flatMap((y) => y.pulls)
      .reduce((a, b) => (b.mergedAt > a.mergedAt ? b : a));
  const tagged = new Set<string>();
  for (const x of releases) {
    const tag = `${x.repo} v${x.version}`;
    if (tagged.has(tag)) continue;
    tagged.add(tag);
    const pull = built(x);
    const minutes = Math.min(r.int(6, 11), (x.at - pull.mergedAt) / MINUTE - 14);
    run({ workflow: 'Release', plan: RELEASE, repo: x.repo, at: x.at - minutes * MINUTE, sha: pull.sha, branch: null, tag: `v${x.version}`, trigger: 'push', pull });
  }

  // GitHub numbers the runs of a workflow; attempts share their number.
  runs.sort((a, b) => a.queuedAt - b.queuedAt);
  const last = new Map<string, number>();
  const numbers = new Map<string, number>();
  for (const p of runs) {
    const workflow = `${p.repoUrl} ${p.pipeline}`;
    if (!numbers.has(p.runId)) {
      const next = (last.get(workflow) ?? r.int(240, 1900)) + 1;
      last.set(workflow, next);
      numbers.set(p.runId, next);
    }
    await ingestPipeline(ctx, gh, { ...p, number: numbers.get(p.runId)! });
    received.github.push({ at: p.finishedAt!, event: 'workflow_run.completed', produced: { pipelines: 1, jobs: p.jobs.length } });
  }

  for (const x of releases) {
    const pods = PODS[x.service] ?? 2;
    await ingestDeployment(ctx, cd, {
      externalId: `shop-prod/${x.service}/${x.version}`,
      repoUrl: repoUrl(x.repo),
      service: x.service,
      serviceHints: [x.service],
      env: ENV,
      envFallback: null,
      version: x.version,
      sha: built(x).sha,
      ref: `v${x.version}`,
      status: x.failure ? 'failed' : 'success',
      startedAt: x.at - (x.failure ? 318 : r.int(70, 200)) * SEC,
      finishedAt: x.at,
      eventAt: x.at,
      url: `https://argocd.acme.example/applications/argocd/${x.service}`,
      author: 'Argo CD',
      description: x.failure ?? [`Argo CD synced \`${x.service}\` to \`ghcr.io/acme/${x.service}:${x.version}\` (${pods}/${pods} pods healthy).`, x.note].filter(Boolean).join('\n\n'),
      labels: [],
      commits: x.pulls.map((c) => ({ sha: c.sha, message: squashed(c), author: c.author, timestamp: c.mergedAt, prNumber: c.number })),
    });
    received.argocd.push({ at: x.at, event: x.failure ? 'on-sync-failed' : 'on-deployed', produced: { deployments: 1 } });
  }

  // demo-incidents: the first slow searches came the afternoon after search 0.19.4, twelve minutes before the incident.
  const slow = Math.floor(S / DAY) * DAY - 5 * DAY + 14 * HOUR + 5 * MINUTE;
  await attributeIncident(ctx, cd, {
    id: null,
    name: 'Slow search results',
    severity: 'SEV-3',
    services: ['search'],
    team: null,
    env: ENV,
    version: null,
    sha: null,
    startedAt: slow - 12 * MINUTE,
    finishedAt: slow + 33 * MINUTE,
  });

  for (const [integration, log] of [
    [github, received.github],
    [argocd, received.argocd],
  ] as const) {
    log.sort((a, b) => a.at - b.at);
    for (const { at, event, produced } of log.slice(-30))
      await recordDelivery(ctx, integration.id, { event, deliveryId: randomUUID(), outcome: 'accepted', reason: null, status: 202, durationMs: r.int(6, 40), bytes: r.int(6000, 28_000), produced }, at);
    await ctx.db
      .update(devtoolsIntegrations)
      .set({ acceptedCount: log.length, createdAt: new Date(S - 40 * DAY) })
      .where(eq(devtoolsIntegrations.id, integration.id));
  }

  return { lines: [`Delivery:     ${releases.length} deployments and ${runs.length} CI runs of the last month (/delivery, /ci)`] };
};

interface Received {
  at: number;
  event: string;
  produced: DevtoolsProduced;
}
