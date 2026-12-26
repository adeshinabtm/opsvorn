// Demo data of quality gates (/quality): five weeks of code coverage of Acme's repositories, seven
// rules, the checks of the last two weeks' pull requests and what the gate said about each release.
//
// Builds are checked by the real code at the time their CI run ended, against the test results of
// scripts/demo-delivery.ts, the scans of demo-codesec.ts and the synthetic batches of demo-e2e.ts:
//   - pull requests whose first commit failed its tests fail, and pass with their last commit
//   - web-frontend #2836 is open and fails: most of the lines it changes have no test
//   - acme/checkout #482 adds a path traversal, the first commit of acme/shop #482 fails a browser test
// Releases can't be: the traces of the demo only arrive after its data is set up. Their results are
// written down here and agree with what the APM page says later: checkout 2.15.0 is worse than
// 2.14.3, everything else was fine. The failed one asked whether to roll back (demo-workflows.ts).
import { and, asc, eq, inArray, like, sql } from 'drizzle-orm';
import { ciPipelineRuns, codesecRepos, codesecScans, devtoolsDeployments, qualityRules, qualityRuns, syntheticBatches, workflowRuns, workflows } from '../src/db/schema';
import type { Ctx } from '../src/engine/context';
import { evaluateRule, monitorsOf, type RuleRow } from '../src/quality/evaluate';
import { storeCoverage } from '../src/quality/reports';
import { startRun } from '../src/quality/runs';
import { formatPercent, GATE_DEFAULTS, type GateKind, type GateRuleResult, type GateScope, type GateStage, type LineRanges } from '../src/shared/quality';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import type { DemoKit, DemoSeed } from './demo-kit';
import { CHECKOUT_GATE, demoReleases, demoUnreleased, repoUrl, sha1, type DemoPull } from './demo-releases';
import { DAY, MINUTE, Random, seeded } from './demo-shop';

const SECOND = 1000;

/** What a line of source is: no code, code without a test, or covered by the unit or only by the integration tests. */
type Line = 0 | 1 | 2 | 3;
type Tree = Map<string, Line[]>;

interface Repo {
  /** Share of covered lines before the first pull request, in percent. */
  covered: number;
  /** Suites that report on their own; the others send one report. */
  flags?: string[];
  files: string[];
}

const REPOS: Record<string, Repo> = {
  'web-frontend': {
    covered: 70,
    files: [
      'src/App.tsx',
      'src/api/client.ts',
      'src/api/orders.ts',
      'src/components/AddToCart.tsx',
      'src/components/CartDrawer.tsx',
      'src/components/Header.tsx',
      'src/components/ProductCard.tsx',
      'src/components/ProductGallery.tsx',
      'src/components/ProductPrice.tsx',
      'src/hooks/useCart.ts',
      'src/hooks/useCheckout.ts',
      'src/lib/currency.ts',
      'src/lib/tracking.ts',
      'src/pages/Account.tsx',
      'src/pages/Checkout.tsx',
      'src/pages/Product.tsx',
      'src/pages/Search.tsx',
    ],
  },
  'shop-backend': {
    covered: 77,
    flags: ['unit', 'integration'],
    files: [
      'checkout/src/main/java/com/acme/checkout/CheckoutController.java',
      'checkout/src/main/java/com/acme/checkout/cart/CartService.java',
      'checkout/src/main/java/com/acme/checkout/orders/OrderRepository.java',
      'checkout/src/main/java/com/acme/checkout/orders/OrderService.java',
      'checkout/src/main/java/com/acme/checkout/payment/PaymentClient.java',
      'checkout/src/main/java/com/acme/checkout/pricing/PriceCalculator.java',
      'checkout/src/main/java/com/acme/checkout/shipping/ShippingRates.java',
      'order-worker/src/main/java/com/acme/orders/OrderConsumer.java',
      'order-worker/src/main/java/com/acme/orders/email/ReceiptMailer.java',
      'order-worker/src/main/java/com/acme/orders/export/WarehouseExport.java',
    ],
  },
  payments: {
    covered: 91,
    files: ['cmd/payments/main.go', 'internal/api/charges.go', 'internal/api/refunds.go', 'internal/ledger/ledger.go', 'internal/ledger/postings.go', 'internal/stripe/client.go', 'internal/webhooks/handler.go'],
  },
  catalog: { covered: 84, files: ['cmd/catalog/main.go', 'internal/catalog/categories.go', 'internal/catalog/products.go', 'internal/http/router.go', 'internal/images/resize.go', 'internal/store/postgres.go'] },
  'api-gateway': { covered: 79, files: ['cmd/gateway/main.go', 'internal/auth/jwt.go', 'internal/limits/bucket.go', 'internal/proxy/proxy.go', 'internal/proxy/retry.go', 'internal/routes/table.go'] },
  search: { covered: 86, files: ['search/api.py', 'search/backends/elastic.py', 'search/facets.py', 'search/index/builder.py', 'search/query/parser.py', 'search/ranking/score.py', 'search/synonyms.py'] },
  recommendations: { covered: 73, files: ['recommendations/api.py', 'recommendations/features/history.py', 'recommendations/features/session.py', 'recommendations/model/loader.py', 'recommendations/model/rank.py', 'recommendations/store.py'] },
};

/** Share of the changed lines with a test, where the story says so; the others get 80 to 100 %. */
const TESTED: Record<string, number> = { 'web-frontend#2836': 0.35, 'shop-backend#1207': 1, 'shop-backend#1187': 0.86, 'search#612': 0.95 };

const isCode = (path: string) => /\.(tsx?|java|go|py)$/.test(path) && !/(^|\/)(tests?|__tests__|migrations|e2e)\/|\.(test|spec|stories|d)\.tsx?$|_test\.(go|py)$|(^|\/)test_|Test\.java$/.test(path);
const hash = (text: string) => parseInt(sha1(text).slice(0, 8), 16);

/** Source text as coverage tools see it: blocks of statements between lines without code. */
function lines(r: Random, count: number, covered: number): Line[] {
  const out: Line[] = [];
  while (out.length < count) {
    for (let i = r.int(1, 3); i > 0; i--) out.push(0);
    const kind: Line = !r.chance(covered) ? 1 : r.chance(0.8) ? 2 : 3;
    for (let i = r.int(3, 11); i > 0; i--) out.push(kind);
  }
  return out.slice(0, count);
}

function change(tree: Tree, repo: string, pull: DemoPull, tested: number): Record<string, LineRanges> {
  const changes: Record<string, LineRanges> = {};
  for (const path of pull.files.filter(isCode)) {
    const r = new Random(seeded(hash(`${repo}#${pull.number}:${path}`)));
    const file = tree.get(path)!;
    const added = r.int(9, 38);
    const at = r.int(0, file.length);
    file.splice(at, 0, ...lines(r, added, 1));
    // The untested part is one branch at the end of the change.
    const code = Array.from({ length: added }, (_, i) => at + i).filter((i) => file[i]);
    for (const i of code.slice(Math.ceil(code.length * tested))) file[i] = 1;
    changes[path] = [[at + 1, at + added]];
  }
  return changes;
}

const lcov = (tree: Tree, hit: (line: Line) => boolean) =>
  [...tree].map(([path, file]) => `SF:${path}\n${file.flatMap((line, i) => (line ? [`DA:${i + 1},${hit(line) ? 1 + (i % 7) : 0}`] : [])).join('\n')}\nend_of_record`).join('\n');

/** Every pull request of a repository in the order it was merged, then the open ones. */
function history(start: number): Map<string, DemoPull[]> {
  const byRepo = new Map<string, Map<number, DemoPull>>();
  const add = (repo: string, pull: DemoPull) => {
    if (!byRepo.has(repo)) byRepo.set(repo, new Map());
    byRepo.get(repo)!.set(pull.number, pull);
  };
  for (const release of demoReleases(start)) for (const pull of release.pulls) add(release.repo, pull);
  const { merged, open } = demoUnreleased(start);
  for (const x of merged) add(x.repo, x.pull);
  const out = new Map([...byRepo].map(([repo, pulls]) => [repo, [...pulls.values()].sort((a, b) => a.mergedAt - b.mergedAt)]));
  for (const x of open) out.set(x.repo, [...(out.get(x.repo) ?? []), x.pull]);
  return out;
}

interface RulePlan extends Partial<Pick<RuleRow, 'watchMinutes' | 'blocking' | 'workflowId'>> {
  name: string;
  kind: GateKind;
  stage: GateStage;
  scope?: Partial<GateScope>;
}

async function createRules(kit: DemoKit): Promise<Map<string, RuleRow>> {
  const [workflow] = await kit.ctx.db.select({ id: workflows.id }).from(workflows).where(eq(workflows.name, 'Roll back a failed release')).limit(1);
  const list: RulePlan[] = [
    { name: 'No new failing tests', kind: 'tests', stage: 'build' },
    { name: 'Changed lines are tested', kind: 'coverage', stage: 'build' },
    { name: 'No critical or high findings', kind: 'code_security', stage: 'build', scope: { repos: ['acme/checkout'] } },
    { name: 'Browser tests of the preview pass', kind: 'synthetics', stage: 'build', scope: { repos: ['acme/shop'] } },
    { name: CHECKOUT_GATE.rule, kind: 'version', stage: 'deployment', scope: { envs: ['prod'] }, watchMinutes: 30, workflowId: workflow?.id ?? null },
    { name: 'No new alerts after a release', kind: 'monitors', stage: 'deployment', scope: { envs: ['prod'] }, watchMinutes: 30 },
    { name: 'Error budget left', kind: 'slo', stage: 'deployment', scope: { envs: ['prod'] }, watchMinutes: 30, blocking: false },
  ];
  const rules = new Map<string, RuleRow>();
  for (const [i, { scope, ...rule }] of list.entries()) {
    const saved = await kit.api('POST', '/quality/rules', { ...rule, config: GATE_DEFAULTS[rule.kind], scope: { repos: [], branches: [], services: [], envs: [], ...scope } });
    const at = new Date(kit.start - 40 * DAY + i * 4 * MINUTE);
    const [row] = await kit.ctx.db.update(qualityRules).set({ createdAt: at, updatedAt: at }).where(eq(qualityRules.id, saved.id)).returning();
    rules.set(rule.kind, row!);
  }
  return rules;
}

/** When the last CI run of each commit ended. */
async function builtAt(ctx: Ctx, shas: string[]): Promise<Map<string, number>> {
  const found = await ctx.db
    .select({ sha: ciPipelineRuns.sha, at: sql<string>`max(${ciPipelineRuns.finishedAt})` })
    .from(ciPipelineRuns)
    .where(inArray(ciPipelineRuns.sha, shas))
    .groupBy(ciPipelineRuns.sha);
  return new Map(found.flatMap((x) => (x.sha && x.at ? [[x.sha, new Date(x.at).getTime()] as const] : [])));
}

export const seed: DemoSeed = async (kit) => {
  const { ctx, start: S } = kit;
  const rules = await createRules(kit);
  const checks: Array<{ at: number; subject: { repo: string; sha: string; branch: string; base: string | null; pr: number } }> = [];

  for (const [repo, pulls] of history(S)) {
    const plan = REPOS[repo];
    if (!plan) continue;
    const tree: Tree = new Map();
    for (const path of [...new Set([...plan.files, ...pulls.flatMap((p) => p.files.filter(isCode))])].sort()) {
      const r = new Random(seeded(hash(`${repo}:${path}`)));
      const share = Math.min(0.99, Math.max(0.2, (plan.covered + 11 * r.gauss()) / 100));
      tree.set(path, lines(r, r.int(60, 260), share));
    }
    const first = (pull: DemoPull) => sha1(`${repo}#${pull.number}:first`);
    const built = await builtAt(ctx, pulls.flatMap((p) => [first(p), p.headSha, p.sha]));

    const report = async (at: number, files: Tree, commit: { sha: string; branch: string; base: string | null; pr: number | null }, changes: Record<string, LineRanges> | null) => {
      const flags = plan.flags ?? [''];
      for (const flag of flags) {
        const hit = flag === 'unit' ? (x: Line) => x === 2 : flag === 'integration' ? (x: Line) => x === 3 : (x: Line) => x > 1;
        await storeCoverage(ctx, { ...commit, repositoryUrl: repoUrl(repo), baseBranch: commit.pr ? 'main' : null, flag, files: null, changes, reports: [{ name: 'lcov.info', text: lcov(files, hit) }] }, at);
      }
    };

    let main: string | null = null;
    for (const pull of pulls) {
      const key = `${repo}#${pull.number}`;
      const tested = TESTED[key] ?? new Random(seeded(hash(key))).between(0.8, 1);
      const pr = { branch: pull.branch, base: main, pr: pull.number };
      const push = async (sha: string, files: Tree, share: number, at: number | undefined) => {
        const changes = change(files, repo, pull, share);
        if (!at) return;
        await report(at - 40 * SECOND, files, { sha, ...pr }, changes);
        if (at > S - 14 * DAY) checks.push({ at: at - 15 * SECOND, subject: { repo: `acme/${repo}`, sha, ...pr } });
      };
      const copy = () => new Map([...tree].map(([path, file]) => [path, [...file]]));
      await push(first(pull), copy(), tested * 0.75, built.get(first(pull)));
      const files = copy();
      await push(pull.headSha, files, tested, built.get(pull.headSha));
      const merged = built.get(pull.sha);
      if (!merged) continue;
      for (const [path, file] of files) tree.set(path, file);
      await report(merged - 40 * SECOND, tree, { sha: pull.sha, branch: 'main', base: main, pr: null }, null);
      main = pull.sha;
    }
  }

  // Preview deployments with browser tests, and the scanned pull request.
  const batches = await ctx.db.select().from(syntheticBatches).where(sql`${syntheticBatches.metadata}::jsonb ->> 'pullRequest' is not null`).orderBy(asc(syntheticBatches.createdAt));
  for (const b of batches) {
    const m = b.metadata;
    if (m.repository && m.commit && m.branch && b.finishedAt) checks.push({ at: b.finishedAt.getTime() + 4 * SECOND, subject: { repo: m.repository, sha: m.commit, branch: m.branch, base: null, pr: Number(m.pullRequest) } });
  }
  const scans = await ctx.db
    .select({ scan: codesecScans, repo: codesecRepos.name })
    .from(codesecScans)
    .innerJoin(codesecRepos, eq(codesecRepos.id, codesecScans.repoId))
    .where(and(sql`${codesecScans.pr} is not null`, eq(codesecScans.status, 'completed')));
  for (const { scan, repo } of scans) {
    if (scan.commit) checks.push({ at: (scan.finishedAt ?? scan.createdAt).getTime() + 6 * SECOND, subject: { repo, sha: scan.commit, branch: scan.branch, base: scan.baseCommit, pr: scan.pr! } });
  }
  for (const { at, subject } of checks.sort((a, b) => a.at - b.at)) await startRun(ctx, { stage: 'build', source: 'cli', subject: { service: null, env: null, version: null, ...subject } }, at);

  // The releases of the last two weeks.
  const deployed = await ctx.db
    .select()
    .from(devtoolsDeployments)
    .where(and(eq(devtoolsDeployments.env, 'prod'), eq(devtoolsDeployments.status, 'success')))
    .orderBy(asc(devtoolsDeployments.finishedAt));
  const last = new Map<string, string>();
  let failed = 0;
  for (const d of deployed) {
    const { service, version } = d;
    const at = d.finishedAt?.getTime();
    if (!service || !version || !at) continue;
    const previous = last.get(service);
    last.set(service, version);
    if (at < S - 14 * DAY || !previous || previous === version) continue;
    const bad = service === 'checkout' && version === '2.15.0';
    const subject = { repo: d.repo, sha: d.sha, branch: null, base: null, pr: null, service, env: 'prod', version };
    const result = (rule: RuleRow, r: Omit<GateRuleResult, 'ruleId' | 'name' | 'kind' | 'blocking'>): GateRuleResult => ({ ruleId: rule.id, name: rule.name, kind: rule.kind, blocking: rule.blocking, ...r });
    const watched = (await monitorsOf(ctx, GATE_DEFAULTS.monitors, subject)).length;
    const budget = await evaluateRule(ctx, rules.get('slo')!, { subject, startedAt: at, now: S });
    const still = bad ? 'waiting' : 'passed';
    const results = [
      result(rules.get('version')!, {
        outcome: bad ? 'failed' : 'passed',
        summary: bad ? `${version} is worse than ${previous}` : `${version} is as good as ${previous}`,
        items: bad ? ['POST /checkout: error rate 2.71% vs 0.00%', 'POST /checkout: p95 1.06 s vs 448 ms'] : [],
        link: `/apm/services/${service}?tab=deployments&env=prod`,
      }),
      result(
        rules.get('monitors')!,
        watched
          ? { outcome: still, summary: `${watched === 1 ? '1 monitor' : `${watched} monitors`} fine`, items: [], link: '/monitors' }
          : { outcome: bad ? 'waiting' : 'no_data', summary: `No monitor has the tag service:${service}`, items: [], link: null },
      ),
      result(
        rules.get('slo')!,
        budget.link
          ? { outcome: still, summary: `${formatPercent(58 + (hash(`${service} ${version}`) % 400) / 10)} of the error budget left`, items: [], link: budget.link }
          : { outcome: bad ? 'waiting' : 'no_data', summary: budget.summary, items: [], link: null },
      ),
    ];
    const finishedAt = new Date(at + (bad ? CHECKOUT_GATE.after : 30 * MINUTE));
    const passed = results.filter((r) => r.outcome === 'passed').length;
    const summary = bad ? `Failed: ${CHECKOUT_GATE.rule}` : passed === results.length ? `All ${passed} rules passed` : `${passed} of ${results.length} rules passed, the others had nothing to check`;
    const [undo] = bad
      ? await ctx.db
          .select({ id: workflowRuns.id, workflowId: workflows.id, name: workflows.name })
          .from(workflowRuns)
          .innerJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
          .where(like(workflowRuns.triggerKey, `gate:${CHECKOUT_GATE.run}%`))
      : [];
    await ctx.db.insert(qualityRuns).values({
      ...(bad ? { id: CHECKOUT_GATE.run } : {}),
      ...subject,
      stage: 'deployment',
      status: bad ? 'failed' : 'passed',
      results,
      summary,
      source: 'automatic',
      workflowRuns: undo ? [{ workflowId: undo.workflowId, name: undo.name, runId: undo.id }] : [],
      deploymentId: d.id,
      startedAt: new Date(at + 11 * SECOND),
      watchUntil: new Date(at + 30 * MINUTE),
      finishedAt,
    });
    if (!bad) continue;
    failed++;
    await writeChangeEvent(ctx, {
      ts: finishedAt.getTime(),
      kind: 'custom',
      title: `Quality gate failed: ${service} ${version} in prod`,
      text: `${results[0]!.name}: ${[results[0]!.summary, ...results[0]!.items].join('\n- ')}`,
      service,
      env: 'prod',
      version,
      source: 'quality-gates',
      alertType: 'error',
      url: `${ctx.config.baseUrl}/quality/runs/${CHECKOUT_GATE.run}`,
      dedupKey: `quality-gate:${CHECKOUT_GATE.run}`,
    });
  }

  const [total] = await ctx.db.select({ n: sql<number>`count(*)::int`, failed: sql<number>`count(*) filter (where ${qualityRuns.status} = 'failed')::int` }).from(qualityRuns);
  return { lines: [`Quality:      ${rules.size} rules, ${total?.n ?? 0} checks with ${total?.failed ?? 0} failed${failed ? ' (checkout 2.15.0 among them)' : ''}, and the code coverage of ${Object.keys(REPOS).length} repositories: /quality`] };
};
