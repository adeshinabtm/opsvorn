// Data for other areas: the commits a release shipped (error tracking's suspect commits and source
// links, with the files each commit changed) and the CI test results of a commit (quality gates).
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ciTests, devtoolsCommits, devtoolsDeployments, serviceDefinitions } from '../src/db/schema';
import type { CiTestStatus } from '../src/shared/devtools';
import { ingestTests } from '../src/telemetry/devtools/ci';
import type { TestRecord } from '../src/telemetry/devtools/model';
import { ciTestSummary, gateTestName, releaseCommits, repoPathKey, type TestResultsQuery } from '../src/telemetry/devtools/sources';
import { connect, DAY, deliver, HOUR, iso, shaOf, type Connected } from './devtools-helpers';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const NOW = Date.now();
const T = Math.floor((NOW - 10 * DAY) / HOUR) * HOUR;

let h: Harness;
let gh: Connected;
const ctx = () => h.opsvorn.ctx;

beforeAll(async () => {
  h = await bootIntake();
  gh = await connect(h, 'github', { name: 'acme', config: { services: [{ match: 'acme/checkout', service: 'checkout' }] } });
}, 120_000);

afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------- GitHub payloads

const REPO = { id: 1, name: 'checkout', full_name: 'acme/checkout', html_url: 'https://github.com/acme/checkout', default_branch: 'main' };

interface CommitSpec {
  sha: string;
  message: string;
  at: number;
  added?: string[];
  modified?: string[];
  removed?: string[];
}

function push(branch: string, pushedAt: number, commits: CommitSpec[]): Json {
  const list = commits.map((c) => ({
    id: c.sha,
    message: c.message,
    timestamp: iso(c.at),
    author: { name: 'Dana Dev', username: 'dana' },
    url: `https://github.com/acme/checkout/commit/${c.sha}`,
    added: c.added ?? [],
    modified: c.modified ?? [],
    removed: c.removed ?? [],
  }));
  return {
    ref: `refs/heads/${branch}`,
    before: shaOf(`${branch}:before:${pushedAt}`),
    after: commits[commits.length - 1]!.sha,
    created: false,
    deleted: false,
    forced: false,
    commits: list,
    head_commit: list[list.length - 1],
    repository: { ...REPO, pushed_at: Math.floor(pushedAt / 1000) },
    sender: { login: 'dana' },
  };
}

function deploymentStatus(id: number, sha: string, version: string, createdAt: number, at: number): Json {
  return {
    action: 'created',
    deployment: { id, sha, ref: 'main', task: 'deploy', environment: 'production', production_environment: true, payload: { version }, created_at: iso(createdAt), creator: { login: 'deploy-bot' } },
    deployment_status: { id: id * 10, state: 'success', environment: 'production', created_at: iso(at) },
    repository: REPO,
    sender: { login: 'deploy-bot' },
  };
}

async function github(event: string, payload: Json): Promise<void> {
  const res = await deliver(h, gh, payload, { event });
  expect(res.statusCode, res.body).toBeLessThan(300);
}

// ---------------------------------------------------------------- release commits

describe('commits of a release', () => {
  const p0 = shaOf('src:p0');
  const c1 = shaOf('src:c1');
  const c2 = shaOf('src:c2');
  const m1 = shaOf('src:m1');
  const d1 = shaOf('src:d1');

  beforeAll(async () => {
    await github('push', push('main', T - DAY - HOUR, [{ sha: p0, message: 'Tune checkout retries', at: T - DAY - 2 * HOUR, modified: ['src/checkout/retry.ts'] }]));
    await github('deployment_status', deploymentStatus(200, p0, '2.3.0', T - DAY, T - DAY + 5 * MIN));

    await github('push', push('feat/totals', T + HOUR, [{ sha: c1, message: 'Cache cart totals', at: T, added: ['src/cart/totals.ts'], modified: ['src/cart/index.ts'] }]));
    await github('push', push('feat/totals', T + 2 * HOUR, [{ sha: c2, message: 'Skip address lookup', at: T + 90 * MIN, modified: ['src/address/lookup.ts'] }]));
    // The merge push lists the branch commits again; here without their files, which are kept.
    await github(
      'push',
      push('main', T + 5 * HOUR, [
        { sha: c1, message: 'Cache cart totals', at: T },
        { sha: c2, message: 'Skip address lookup', at: T + 90 * MIN },
        { sha: m1, message: 'Merge pull request #7 from acme/feat/totals', at: T + 5 * HOUR, modified: ['src/cart/totals.ts', 'src/address/lookup.ts'] },
      ]),
    );
    await github('push', push('main', T + 6 * HOUR, [{ sha: d1, message: 'Fix checkout copy', at: T + 6 * HOUR, modified: ['src/checkout/copy.ts'], removed: ['src/checkout/old-copy.ts'] }]));
    await github('deployment_status', deploymentStatus(201, d1, 'v2.4.0', T + 8 * HOUR, T + 8 * HOUR + 10 * MIN));
  });

  it('stores the files each pushed commit changed', async () => {
    const rows = await ctx().db.select({ sha: devtoolsCommits.sha, files: devtoolsCommits.files }).from(devtoolsCommits).where(eq(devtoolsCommits.repo, 'acme/checkout'));
    const files = Object.fromEntries(rows.map((r) => [r.sha, r.files]));
    expect(files[c1]).toEqual(['src/cart/totals.ts', 'src/cart/index.ts']);
    expect(files[d1]).toEqual(['src/checkout/copy.ts', 'src/checkout/old-copy.ts']);
  });

  it('lists what landed since the previous deployment, the deployed commit first', async () => {
    const rc = await releaseCommits(ctx(), 'checkout', '2.4.0');
    expect(rc?.repoUrl).toBe('https://github.com/acme/checkout');
    expect(rc!.commits[0]).toEqual({
      sha: d1,
      message: 'Fix checkout copy',
      author: 'Dana Dev',
      files: ['src/checkout/copy.ts', 'src/checkout/old-copy.ts'],
      url: `https://github.com/acme/checkout/commit/${d1}`,
      ts: iso(T + 6 * HOUR),
    });
    expect(rc!.commits.map((c) => c.sha).sort()).toEqual([c1, c2, m1, d1].sort());
    expect(rc!.commits.find((c) => c.sha === c1)).toMatchObject({ message: 'Cache cart totals', files: ['src/cart/totals.ts', 'src/cart/index.ts'], ts: iso(T + 5 * HOUR) });
    expect(rc!.commits.find((c) => c.sha === m1)!.files).toEqual(['src/cart/totals.ts', 'src/address/lookup.ts']);

    // The release names error tracking and deploy tools use for the same version.
    for (const name of ['v2.4.0', 'checkout@2.4.0', d1.slice(0, 12)]) expect((await releaseCommits(ctx(), 'checkout', name))?.commits.map((c) => c.sha), name).toEqual(rc!.commits.map((c) => c.sha));
  });

  it('a first deployment ships what landed with its commit; unknown releases are null', async () => {
    const first = await releaseCommits(ctx(), 'checkout', '2.3.0');
    expect(first?.commits).toEqual([expect.objectContaining({ sha: p0, files: ['src/checkout/retry.ts'] })]);
    expect(await releaseCommits(ctx(), 'checkout', '9.9.9')).toBeNull();
    expect(await releaseCommits(ctx(), 'payments', '2.4.0')).toBeNull();
    expect(await releaseCommits(ctx(), 'checkout', '')).toBeNull();
  });

  it('gives error tracking its suspect commits and source links (bound at startup)', async () => {
    const stack = "TypeError: Cannot read properties of undefined (reading 'total')\n    at cartTotals (/app/src/cart/totals.ts:12:17)\n    at renderCopy (/app/src/checkout/copy.ts:3:5)";
    const sent = await h.api<Json>('POST', '/errors/events', { eventId: 'devtools-suspects-1', service: 'checkout', env: 'production', release: 'checkout@2.4.0', platform: 'node', stack });
    const d = await h.api<Json>('GET', `/errors/issues/${sent.events[0].issueId}`);
    // c1 and the merge m1 touched the top frame's file, d1 the next frame's; the release table has no commits.
    const suspects = d.suspectCommits as Json[];
    expect(suspects.map((c) => c.sha).slice(0, 2).sort()).toEqual([c1, m1].sort());
    expect(suspects[2]).toMatchObject({ sha: d1, release: '2.4.0', url: `https://github.com/acme/checkout/commit/${d1}`, matched: [{ file: 'src/checkout/copy.ts', line: 3 }] });
    expect(d.sourceLinks).toContain(`https://github.com/acme/checkout/blob/${d1}/src/cart/totals.ts#L12`);
  });

  it('uses the commits a deployment reported, and the catalog repository of unmapped deployments', async () => {
    const s1 = shaOf('search:s1');
    const x1 = shaOf('search:x1');
    const x2 = shaOf('search:x2');
    const res = await h.send('POST', '/intake/v1/deployments', {
      service: 'search',
      env: 'production',
      version: '3.1.0',
      repository_url: 'https://github.com/acme/search',
      sha: s1,
      commits: [{ sha: x1, message: 'Speed up ranking', author: 'Ravi' }, x2],
      started_at: iso(NOW - HOUR),
      finished_at: iso(NOW - HOUR + 5 * MIN),
      status: 'success',
    });
    expect(res.statusCode, res.body).toBe(202);
    const rc = await releaseCommits(ctx(), 'search', '3.1.0');
    expect(rc?.commits[0]).toEqual({ sha: s1 });
    expect(rc?.commits.slice(1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sha: x1, message: 'Speed up ranking', author: 'Ravi', url: `https://github.com/acme/search/commit/${x1}` }),
        { sha: x2, url: `https://github.com/acme/search/commit/${x2}`, ts: expect.any(String) },
      ]),
    );

    const b1 = shaOf('billing:b1');
    const at = new Date(NOW - 2 * HOUR);
    await ctx().db.insert(devtoolsCommits).values({ repo: 'acme/billing', sha: b1, message: 'Bill monthly', landedAt: at, pushedAt: at, branch: 'main', files: ['billing/invoice.go'] });
    await ctx().db.insert(devtoolsDeployments).values({ service: null, env: 'production', version: '7.0.0', repo: 'acme/billing', repoUrl: 'https://github.com/acme/billing', sha: b1, provider: 'api', startedAt: at, statusAt: at, status: 'success' });
    expect(await releaseCommits(ctx(), 'billing', '7.0.0')).toBeNull();
    await ctx().db.insert(serviceDefinitions).values({ service: 'billing', repoUrl: 'git@github.com:acme/billing.git' });
    expect(await releaseCommits(ctx(), 'billing', '7.0.0')).toEqual({
      commits: [expect.objectContaining({ sha: b1, message: 'Bill monthly', files: ['billing/invoice.go'] })],
      repoUrl: 'https://github.com/acme/billing',
    });
  });
});

// ---------------------------------------------------------------- CI test results

describe('CI test results of a commit', () => {
  const base = shaOf('ci:base');
  const head = shaOf('src:d1');
  const run = (suite: string, name: string, status: CiTestStatus): TestRecord => ({
    suite,
    name,
    file: null,
    status,
    durationMs: 12,
    errorType: status === 'failed' ? 'failure' : null,
    error: status === 'failed' ? 'expected true' : null,
  });
  const at = (sha: string, ts: number, branch = 'main') => ({ repo: 'acme/checkout', service: 'checkout', pipelineRunId: null, jobId: null, sha, branch, ts });
  const query = (q: Partial<TestResultsQuery>): TestResultsQuery => ({ repo: 'acme/checkout', sha: head, base, branch: null, service: null, env: null, version: null, ignoreKnownFlaky: true, ...q });
  const sorted = (list: string[] | undefined) => [...(list ?? [])].sort();

  beforeAll(async () => {
    // Flaked 40 days ago (outside the 30 day flaky window) and 3 days ago on another branch.
    await ingestTests(ctx(), at(shaOf('ci:ancient'), NOW - 40 * DAY), [run('CartTest', 'total', 'failed'), run('CartTest', 'total', 'passed')], NOW);
    await ingestTests(ctx(), at(shaOf('ci:recent'), NOW - 3 * DAY, 'feat/x'), [run('PayTest', 'capture', 'failed'), run('PayTest', 'capture', 'passed')], NOW);
    await ingestTests(
      ctx(),
      at(base, NOW - 2 * HOUR),
      [
        run('CartTest', 'total', 'passed'),
        run('CartTest', 'tax', 'failed'),
        run('PayTest', 'refund', 'passed'),
        run('PayTest', 'capture', 'passed'),
        run('PayTest', 'void', 'passed'),
        run('UiTest', 'render', 'skipped'),
        run('default', 'lint', 'passed'),
      ],
      NOW,
    );
    await ingestTests(
      ctx(),
      at(head, NOW - HOUR),
      [
        run('CartTest', 'total', 'failed'),
        run('CartTest', 'tax', 'failed'),
        run('PayTest', 'refund', 'failed'),
        run('PayTest', 'refund', 'passed'),
        run('PayTest', 'capture', 'failed'),
        run('PayTest', 'void', 'failed'),
        run('UiTest', 'render', 'skipped'),
        run('default', 'lint', 'passed'),
      ],
      NOW,
    );
    await ctx().db.update(ciTests).set({ quarantined: true }).where(eq(ciTests.name, 'void'));
  });

  it('counts the commit, new failures against the base and flaky tests', async () => {
    const s = await ciTestSummary(ctx(), query({}), NOW);
    expect(s).toMatchObject({ total: 7, passed: 2, failed: 4, skipped: 1, newFlaky: ['PayTest.refund'], source: 'CI Visibility' });
    // Already failing on the base: tax. Known flaky: capture (flaked 3 days ago) and void (quarantined).
    expect(s!.newFailures).toEqual(['CartTest.total']);
    expect(sorted(s!.knownFlakyFailures)).toEqual(['PayTest.capture', 'PayTest.void']);

    const strict = await ciTestSummary(ctx(), query({ ignoreKnownFlaky: false }), NOW);
    expect(sorted(strict!.newFailures)).toEqual(['CartTest.total', 'PayTest.capture', 'PayTest.void']);
    expect(strict!.knownFlakyFailures).toEqual([]);
    expect(strict!.newFlaky).toEqual(['PayTest.refund']);

    const noBase = await ciTestSummary(ctx(), query({ base: null }), NOW);
    expect(sorted(noBase!.newFailures)).toEqual(['CartTest.tax', 'CartTest.total']);
  });

  it('finds the commit from a short SHA, a remote URL, a service version or a branch', async () => {
    const expected = await ciTestSummary(ctx(), query({}), NOW);
    const variants: Array<Partial<TestResultsQuery>> = [
      { repo: 'Acme/Checkout', sha: head.slice(0, 10) },
      { repo: 'https://github.com/acme/checkout.git', sha: head.toUpperCase() },
      { repo: 'someone/elsewhere', sha: head },
      { repo: null, sha: null, service: 'checkout', version: '2.4.0', env: 'production' },
      { sha: null, branch: 'main' },
    ];
    for (const v of variants) {
      const s = await ciTestSummary(ctx(), query(v), NOW);
      expect({ ...s, newFailures: sorted(s?.newFailures), knownFlakyFailures: sorted(s?.knownFlakyFailures) }, JSON.stringify(v)).toEqual({
        ...expected,
        newFailures: sorted(expected!.newFailures),
        knownFlakyFailures: sorted(expected!.knownFlakyFailures),
      });
    }
    expect(await ciTestSummary(ctx(), query({ sha: 'f'.repeat(40) }), NOW)).toBeNull();
    expect(await ciTestSummary(ctx(), query({ sha: null }), NOW)).toBeNull();
    expect(await ciTestSummary(ctx(), query({ sha: 'not-a-sha', service: 'checkout', version: '9.9.9' }), NOW)).toBeNull();
  });

  it('names tests the way JUnit-based gates do, and accepts repository paths and URLs', () => {
    expect(gateTestName('CartTest', 'total')).toBe('CartTest.total');
    expect(gateTestName('CartTest', 'CartTest.total')).toBe('CartTest.total');
    expect(gateTestName('Cart', 'Cart totals are cached')).toBe('Cart totals are cached');
    expect(gateTestName('default', 'lint')).toBe('lint');
    expect(repoPathKey('Acme/Platform/Worker.git')).toBe('acme/platform/worker');
    expect(repoPathKey('git@gitlab.com:acme/platform/worker.git')).toBe('acme/platform/worker');
    expect(repoPathKey('https://github.com/acme/checkout/')).toBe('acme/checkout');
    expect(repoPathKey('  ')).toBeNull();
  });
});
