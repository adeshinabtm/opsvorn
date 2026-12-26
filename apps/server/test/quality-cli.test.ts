// "opsvornctl coverage" and "opsvornctl gate", run the way a CI job runs them: a shallow clone of the merge commit of a pull request.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CoverageDetail, GateRule, GateRun } from '../src/shared/quality';
import { CLI, scratchDir } from './gitops-helpers';
import { bootIntake, type Harness } from './intake-helpers';

const lines = (n: number, change: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join('\n');
const lcov = (path: string, hits: number[]) => `SF:${path}\n${hits.map((h, i) => `DA:${i + 1},${h}`).join('\n')}\nend_of_record\n`;

describe('quality gates from CI', () => {
  let h: Harness;
  let tmp: ReturnType<typeof scratchDir>;
  let ci: string;
  let head: string;
  let base: string;
  let env: Record<string, string>;
  let token: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=CI', '-c', 'user.email=ci@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

  function opsvornctl(args: string[], extra: Record<string, string | undefined> = {}) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: ci, env: { ...env, OPSVORN_TOKEN: token, ...extra } as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  }

  beforeAll(async () => {
    h = await bootIntake();
    await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    token = (await h.api<{ token: string }>('POST', '/api-keys', { name: 'CI', role: 'responder' })).token;

    tmp = scratchDir('quality');
    const origin = join(tmp.dir, 'origin.git');
    const work = join(tmp.dir, 'work');
    ci = join(tmp.dir, 'ci');
    git(tmp.dir, 'init', '--bare', origin);
    git(tmp.dir, 'init', work);
    git(work, 'remote', 'add', 'origin', origin);
    mkdirSync(join(work, 'src'));
    writeFileSync(join(work, 'src', 'cart.js'), lines(8));
    writeFileSync(join(work, 'src', 'old.js'), lines(4));
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'Start');
    git(work, 'checkout', '-b', 'feature');
    writeFileSync(join(work, 'src', 'cart.js'), lines(8, { 3: 'better', 4: 'even better' }));
    writeFileSync(join(work, 'src', 'pay.js'), lines(2));
    writeFileSync(join(work, 'src', 'old.js'), lines(3));
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'Improve the cart');
    head = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', 'main');
    writeFileSync(join(work, 'README'), 'Meanwhile on main');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'Unrelated');
    base = git(work, 'rev-parse', 'HEAD');
    git(work, 'merge', '--no-ff', '-m', 'Merge pull request', 'feature');
    const merge = git(work, 'rev-parse', 'HEAD');
    git(work, 'push', 'origin', `${base}:refs/heads/main`, 'feature', `${merge}:refs/pull/7/merge`);
    git(tmp.dir, 'init', ci);
    git(ci, 'remote', 'add', 'origin', pathToFileURL(origin).href);
    git(ci, 'fetch', '--depth=1', 'origin', 'refs/pull/7/merge');
    git(ci, 'checkout', '--detach', 'FETCH_HEAD');

    mkdirSync(join(ci, 'coverage'));
    mkdirSync(join(ci, 'ruby', 'coverage'), { recursive: true });
    mkdirSync(join(ci, 'node_modules', 'x'), { recursive: true });
    // Lines 4 of cart.js and 2 of pay.js are new and never ran.
    writeFileSync(join(ci, 'coverage', 'lcov.info'), lcov(join(ci, 'src', 'cart.js'), [1, 1, 1, 0, 1, 1, 0, 1]));
    writeFileSync(join(ci, 'coverage', 'coverage-final.json'), '{}');
    writeFileSync(join(ci, 'node_modules', 'x', 'lcov.info'), lcov('index.js', [0]));
    writeFileSync(join(ci, 'ruby', 'coverage', '.resultset.json'), JSON.stringify({ RSpec: { coverage: { [join(ci, 'src', 'pay.js')]: { lines: [1, 0] } }, timestamp: 1 } }));
    const event = join(tmp.dir, 'event.json');
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7, head: { sha: head }, base: { sha: base } } }));
    env = {
      PATH: process.env.PATH ?? '',
      HOME: tmp.dir,
      NO_COLOR: '1',
      OPSVORN_URL: `http://127.0.0.1:${(h.opsvorn.app.server.address() as AddressInfo).port}`,
      GITHUB_ACTIONS: 'true',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'acme/shop',
      GITHUB_REF: 'refs/pull/7/merge',
      GITHUB_REF_NAME: '7/merge',
      GITHUB_SHA: merge,
      GITHUB_HEAD_REF: 'feature',
      GITHUB_BASE_REF: 'main',
      GITHUB_EVENT_PATH: event,
      GITHUB_STEP_SUMMARY: join(tmp.dir, 'summary.md'),
    };
  });
  afterAll(async () => {
    await h?.close();
    tmp?.cleanup();
  });

  it('finds the reports, and counts them for the commit of the pull request with its changed lines', async () => {
    // An ingest key is enough.
    const sent = await opsvornctl(['coverage'], { OPSVORN_TOKEN: undefined, OPSVORN_INGEST_KEY: h.key });
    expect(sent.stderr).toBe('');
    expect(sent.code).toBe(0);
    expect(sent.stdout).toContain('Sent 2 reports (LCOV, SimpleCov)');
    expect(sent.stdout).toContain(`of ${head.slice(0, 7)}: 70% of 10 lines covered.`);
    expect(sent.stdout).toContain('Changed lines: 50% of 4 covered.');

    const id = /quality\/coverage\/(\S+)/.exec(sent.stdout)![1];
    const report = await h.api<CoverageDetail>('GET', `/quality/coverage/${id}`);
    expect(report).toMatchObject({ repo: 'acme/shop', sha: head, branch: 'feature', pr: 7, lines: 10, covered: 7 });
    expect(report.patchFiles.map((f) => f.path).sort()).toEqual(['src/cart.js', 'src/pay.js']);

    // One report by name, as an own part of the same commit.
    const one = await opsvornctl(['coverage', 'coverage/lcov.info', '--flag', 'unit', '-o', 'json']);
    expect(JSON.parse(one.stdout)).toMatchObject({ id, files: 1, lines: 10, covered: 7, problems: [] });
  });

  it('sends the many reports of a large repository in several requests', async () => {
    const list = Array.from({ length: 230 }, (_, i) => join(tmp.dir, 'many', `p${i}`));
    for (const [i, dir] of list.entries()) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'lcov.info'), lcov('src/cart.js', Array.from({ length: 8 }, (_, n) => (n === i % 4 ? 1 : 0))));
    }
    const sent = await opsvornctl(['coverage', join(tmp.dir, 'many'), '--flag', 'many', '--sha', 'ab12cd34', '-o', 'json']);
    expect(sent.stderr).toBe('');
    expect(JSON.parse(sent.stdout)).toMatchObject({ lines: 8, covered: 4 });
  });

  it('sends the JUnit reports that the build wrote, not those that are checked in', async () => {
    const suite = (name: string, ...cases: string[]) => `<?xml version="1.0"?>\n<testsuites><testsuite name="${name}">${cases.join('')}</testsuite></testsuites>`;
    mkdirSync(join(ci, 'build', 'test-results'), { recursive: true });
    writeFileSync(join(ci, 'build', 'test-results', 'TEST-cart.xml'), suite('cart', '<testcase name="adds"/>', '<testcase name="removes"><failure message="no"/></testcase>'));
    writeFileSync(join(ci, 'build', 'report.xml'), suite('pay', '<testcase name="pays"/>'));
    writeFileSync(join(ci, 'build', 'empty.xml'), suite('nothing'));
    writeFileSync(join(ci, 'build', 'pom.xml'), '<project/>');

    const sent = await opsvornctl(['junit'], { OPSVORN_TOKEN: undefined, OPSVORN_INGEST_KEY: h.key });
    expect(sent.code).toBe(0);
    expect(sent.stdout).toBe(`Sent 3 test results from 2 reports of ${head.slice(0, 7)}: 1 failed.\n`);
    expect(sent.stderr).toContain('empty.xml: No test cases found');

    await h.api('POST', '/quality/rules', { name: 'Cart tests', stage: 'build', kind: 'tests', scope: { repos: ['acme/shop'] } }).then(async (rule) => {
      const gate = await opsvornctl(['gate']);
      expect(gate.code).toBe(1);
      expect(gate.stdout).toMatch(/✗ Cart tests: /);
      expect(gate.stdout).toContain('removes');
      expect((await h.apiRaw('DELETE', `/quality/rules/${(rule as GateRule).id}`)).statusCode).toBe(204);
    });

    git(ci, 'add', '-f', 'build');
    expect((await opsvornctl(['junit'])).stderr).toContain('No JUnit report found');
    expect((await opsvornctl(['junit', 'build/report.xml'])).stdout).toContain('Sent 1 test result from 1 report');
    git(ci, 'rm', '-r', '-q', '--cached', 'build');
  });

  it('says what is wrong with reports', async () => {
    writeFileSync(join(ci, 'coverage', 'broken.xml'), '<html>no</html>');
    const broken = await opsvornctl(['coverage', 'coverage/broken.xml']);
    expect(broken.code).toBe(1);
    expect(broken.stderr).toContain('broken.xml');
    mkdirSync(join(ci, 'empty'), { recursive: true });
    const none = await opsvornctl(['coverage', 'empty']);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain('No coverage report found');
    expect((await opsvornctl(['coverage', 'empty', '--allow-empty'])).code).toBe(0);
  });

  it('fails the job with the lines that are missing, and passes it when the rules are met', async () => {
    const rule = await h.api<GateRule>('POST', '/quality/rules', { name: 'New code is tested', stage: 'build', kind: 'coverage', config: { minPatch: 80 } });
    const bad = await opsvornctl(['gate']);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toMatch(/✗ New code is tested: .*50%/);
    expect(bad.stdout).toContain('src/cart.js');
    expect(bad.stdout).toMatch(/Details: http\S+\/quality\/runs\//);
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY!, 'utf8');
    expect(summary).toContain('❌ Quality gate');
    expect(summary).toContain('| ❌ | New code is tested |');

    await h.api('PUT', `/quality/rules/${rule.id}`, { ...rule, config: { minPatch: 40 } });
    const good = await opsvornctl(['gate', '-o', 'json']);
    expect(good.code).toBe(0);
    expect(JSON.parse(good.stdout)).toMatchObject({ status: 'passed', source: 'cli', sha: head, base, branch: 'feature', pr: 7 } satisfies Partial<GateRun>);
  });

  it('starts the watch of a deployment without waiting for it', async () => {
    const started = await opsvornctl(['gate', '--stage', 'deployment', '--service', 'shop', '--env', 'prod', '--version', '2.1', '--wait', '0', '-o', 'json']);
    expect(started.code).toBe(0);
    expect(JSON.parse(started.stdout)).toMatchObject({ stage: 'deployment', service: 'shop', env: 'prod', version: '2.1' });
    expect((await opsvornctl(['gate', '--stage', 'release'])).stderr).toContain('--stage must be build or deployment');
  });
});
