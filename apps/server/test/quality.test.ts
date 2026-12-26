// Quality gates and code coverage: report formats, paths, changed lines, rules and their outcomes.
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { changeEvents, coverageParts, coverageReports, monitors, syntheticBatches, syntheticRuns, workflowRuns } from '../src/db/schema';
import { CoverageError, parseCoverage, patchCoverage, pathResolver, toFiles, totals } from '../src/quality/coverage';
import { cleanCoverage } from '../src/quality/reports';
import { advanceOpenRuns, watchDeployments } from '../src/quality/runs';
import type { CoverageDetail, CoverageFile, CoverageRepo, FileCoverage, GateRule, GateRun } from '../src/shared/quality';
import { DAY, iso, shaOf } from './devtools-helpers';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;
const REPO = 'https://github.com/acme/shop';

const read = (text: string, files: string[] | null = null) => {
  const { format, report } = parseCoverage(text);
  const found = toFiles(report, pathResolver(files));
  return { format, files: found.files, ignored: found.ignored, ...totals(found.files) };
};
const byPath = (list: FileCoverage[]) => Object.fromEntries(list.map((f) => [f.path, [f.covered, f.missed]]));

describe('coverage reports', () => {
  const FILES = ['src/cart.ts', 'src/pay.ts'];

  it('reads the common formats into the same lines', () => {
    const lcov = 'TN:\nSF:src/cart.ts\nDA:1,3\nDA:2,1\nDA:3,0\nDA:5,2\nend_of_record\nSF:src/pay.ts\nDA:1,0\nend_of_record\n';
    const cobertura = `<?xml version="1.0"?><!DOCTYPE coverage SYSTEM "http://cobertura.sourceforge.net/xml/coverage-04.dtd"><coverage><sources><source>/build/repo/src</source></sources><packages><package><classes>
      <class filename="cart.ts"><lines><line number="1" hits="3"/><line number="2" hits="1"/><line number="3" hits="0"/><line number="5" hits="2"/></lines></class>
      <class filename="pay.ts"><lines><line number="1" hits="0"/></lines></class></classes></package></packages></coverage>`;
    const clover = `<coverage><project><file name="cart.ts" path="/build/repo/src/cart.ts"><line num="1" type="stmt" count="3"/><line num="2" type="stmt" count="1"/><line num="3" type="stmt" count="0"/><line num="5" type="stmt" count="2"/></file><file name="pay.ts" path="/build/repo/src/pay.ts"><line num="1" type="stmt" count="0"/></file></project></coverage>`;
    const python = JSON.stringify({ meta: { version: '7.6' }, files: { 'src/cart.ts': { executed_lines: [1, 2, 5], missing_lines: [3] }, 'src/pay.ts': { executed_lines: [], missing_lines: [1] } } });
    const at = (line: number) => ({ start: { line, column: 0 }, end: { line, column: 9 } });
    const istanbul = JSON.stringify({
      '/build/repo/src/cart.ts': { path: '/build/repo/src/cart.ts', statementMap: { 0: at(1), 1: at(2), 2: at(3), 3: at(5) }, s: { 0: 3, 1: 1, 2: 0, 3: 2 }, fnMap: {}, f: {}, branchMap: {}, b: {} },
      '/build/repo/src/pay.ts': { path: '/build/repo/src/pay.ts', statementMap: { 0: at(1) }, s: { 0: 0 }, fnMap: {}, f: {}, branchMap: {}, b: {} },
    });
    const simplecov = JSON.stringify({ RSpec: { coverage: { '/build/repo/src/cart.ts': { lines: [3, 1, 0, null, 2] }, '/build/repo/src/pay.ts': { lines: [0] } }, timestamp: 1 } });
    for (const [format, text] of Object.entries({ lcov, cobertura, clover, 'coverage.py': python, istanbul, simplecov })) {
      const r = read(text, FILES);
      expect(r.format.toLowerCase(), format).toContain(format.toLowerCase());
      expect(byPath(r.files), format).toEqual({ 'src/cart.ts': [[[1, 2], [5, 5]], [[3, 3]]], 'src/pay.ts': [[], [[1, 1]]] });
      expect([r.lines, r.covered], format).toEqual([5, 3]);
    }
  });

  it('reads Go profiles and JaCoCo with their package paths', () => {
    const go = 'mode: atomic\ngithub.com/acme/shop/pay/card.go:3.20,5.2 2 4\ngithub.com/acme/shop/pay/card.go:7.2,8.10 1 0\n';
    expect(byPath(read(go, ['pay/card.go', 'main.go']).files)).toEqual({ 'pay/card.go': [[[3, 5]], [[7, 8]]] });
    const jacoco = `<?xml version="1.0"?><!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "report.dtd"><report name="shop"><package name="com/acme"><sourcefile name="Cart.java"><line nr="4" mi="0" ci="3"/><line nr="5" mi="2" ci="0"/></sourcefile></package></report>`;
    expect(byPath(read(jacoco, ['app/src/main/java/com/acme/Cart.java']).files)).toEqual({ 'app/src/main/java/com/acme/Cart.java': [[[4, 4]], [[5, 5]]] });
  });

  it('leaves out files that are not in the repository and refuses other documents', () => {
    const r = read('SF:src/cart.ts\nDA:1,1\nend_of_record\nSF:node_modules/x/index.js\nDA:1,1\nend_of_record\n', FILES);
    expect([r.files.map((f) => f.path), r.ignored]).toEqual([['src/cart.ts'], 1]);
    for (const text of ['', 'hello', '{"a":1}', '<html/>']) expect(() => parseCoverage(text), text).toThrow(CoverageError);
  });

  it('counts only the changed lines that can run', () => {
    const { files } = read('SF:a.ts\nDA:1,1\nDA:2,0\nDA:3,1\nDA:9,0\nend_of_record\n');
    const p = patchCoverage(files, { 'a.ts': [[2, 6]], 'README.md': [[1, 40]] });
    expect([p.lines, p.covered]).toEqual([2, 1]);
    expect(p.files).toEqual([expect.objectContaining({ path: 'a.ts', missed: [[2, 2]] })]);
  });
});

describe('quality gates', () => {
  let h: Harness;
  const ctx = () => h.opsvorn.ctx;
  beforeAll(async () => {
    h = await bootIntake();
  }, 120_000);
  afterAll(async () => {
    await h?.close();
  });

  const lcov = (file: string, hits: number[]) => `SF:${file}\n${hits.map((n, i) => `DA:${i + 1},${n}`).join('\n')}\nend_of_record\n`;
  const upload = async (body: Json) => {
    const res = await h.send('POST', '/intake/v1/ci/coverage', JSON.stringify({ repositoryUrl: REPO, ...body }), { headers: { 'content-type': 'application/json' } });
    expect(res.statusCode, res.body).toBe(202);
    return res.json() as { id: string; files: number; ignored: number; problems: string[] };
  };
  const addRule = (body: Json) => h.api<GateRule>('POST', '/quality/rules', { name: body.kind, stage: 'build', ...body });
  const check = (body: Json) => h.api<GateRun>('POST', '/quality/runs', { repo: REPO, ...body });
  const only = async (body: Json) => {
    for (const r of (await h.api<{ items: GateRule[] }>('GET', '/quality/rules')).items) expect((await h.apiRaw('DELETE', `/quality/rules/${r.id}`)).statusCode).toBe(204);
    return addRule(body);
  };

  const BASE = shaOf('base');
  const HEAD = shaOf('head');

  it('stores reports by flag, compares them with the base and shows the lines', async () => {
    await upload({ sha: BASE, branch: 'main', reports: [{ name: 'lcov.info', text: lcov('src/cart.ts', [1, 1, 1, 1, 1, 1, 1, 1, 1, 0]) }] });
    const head = { sha: HEAD, branch: 'feature', base: BASE, baseBranch: 'main', pr: 7, files: ['src/cart.ts', 'src/pay.ts'] };
    await upload({ ...head, flag: 'unit', changes: { 'src/cart.ts': [[9, 12]] }, reports: [{ text: lcov('/ci/src/cart.ts', [1, 1, 1, 1, 1, 1, 0, 0, 0, 0]) }, { name: 'broken.xml', text: '<a' }] });
    const second = await upload({ ...head, flag: 'e2e', reports: [{ text: lcov('src/cart.ts', [0, 0, 0, 0, 0, 0, 1, 0, 1, 0]) }] });
    const d = await h.api<CoverageDetail>('GET', `/quality/coverage/${second.id}`);
    expect(d).toMatchObject({ repo: 'acme/shop', pr: 7, lines: 10, covered: 8, flags: ['e2e', 'unit'], patch: { lines: 2, covered: 1 }, base: { sha: BASE, percent: 90 } });
    expect(d.byFlag).toEqual([expect.objectContaining({ flag: 'e2e', covered: 2 }), expect.objectContaining({ flag: 'unit', covered: 6 })]);
    expect(d.tree).toEqual([expect.objectContaining({ path: 'src/cart.ts', lines: 10, covered: 8, change: -10 })]);
    const f = await h.api<CoverageFile>('GET', `/quality/coverage/${second.id}/file?path=${encodeURIComponent('src/cart.ts')}`);
    expect(f).toMatchObject({ hit: [[1, 7], [9, 9]], miss: [[8, 8], [10, 10]], changed: [[9, 12]] });
    expect(f.url).toContain(`github.com/acme/shop/blob/${HEAD}/src/cart.ts`);
    const { items } = await h.api<{ items: CoverageRepo[] }>('GET', '/quality/coverage');
    expect(items).toEqual([expect.objectContaining({ repo: 'acme/shop', latest: expect.objectContaining({ sha: BASE }) })]);
  });

  it('takes a single report as the body and refuses unreadable ones', async () => {
    const send = (qs: string, body: string) => h.send('POST', `/intake/v1/ci/coverage?${qs}`, body, { headers: { 'content-type': 'text/plain' } });
    const ok = await send(`repository_url=${encodeURIComponent('git@github.com:acme/other.git')}&sha=${HEAD}&branch=main`, lcov('a.ts', [1, 0]));
    expect(ok.statusCode, ok.body).toBe(202);
    expect((await send(`repository_url=${encodeURIComponent(REPO)}&sha=nope`, lcov('a.ts', [1]))).statusCode).toBe(400);
    const bad = await send(`repository_url=${encodeURIComponent(REPO)}&sha=${shaOf('x')}`, 'no report');
    expect(bad.statusCode).toBe(400);
    const noKey = await h.send('POST', `/intake/v1/ci/coverage?repository_url=x&sha=${HEAD}`, lcov('a.ts', [1]), { headers: { 'content-type': 'text/plain' }, key: null });
    expect(noKey.statusCode).toBe(401);
  });

  it('checks coverage limits and says which lines are missing', async () => {
    await only({ kind: 'coverage', config: { minTotal: 75, maxDrop: 15, minPatch: 40 } });
    expect(await check({ sha: HEAD })).toMatchObject({ status: 'passed', summary: 'The rule passed' });
    await only({ kind: 'coverage', name: 'Coverage', config: { minTotal: 85, maxDrop: 5, minPatch: 80 } });
    const run = await check({ sha: HEAD.slice(0, 10) });
    expect(run).toMatchObject({ status: 'failed', summary: 'Failed: Coverage', source: 'api' });
    expect(run.results[0]!.items.join('\n')).toMatch(/80% of all lines.*85%[\s\S]*Down from 90%[\s\S]*50% of the changed lines[\s\S]*src\/cart\.ts: lines 10/);
    // One flag alone.
    await only({ kind: 'coverage', config: { minTotal: 50, flag: 'unit' } });
    expect((await check({ sha: HEAD })).results[0]).toMatchObject({ outcome: 'passed', summary: expect.stringContaining('60% of all lines') });
  });

  it('treats missing data and warnings as the rule says', async () => {
    const sha = shaOf('unknown');
    await only({ kind: 'coverage', config: { minTotal: 50 } });
    expect(await check({ sha })).toMatchObject({ status: 'passed', results: [{ outcome: 'no_data' }] });
    await only({ kind: 'coverage', config: { minTotal: 50 }, onNoData: 'fail' });
    expect(await check({ sha })).toMatchObject({ status: 'failed' });
    await only({ kind: 'coverage', name: 'Soft', config: { minTotal: 99 }, blocking: false });
    expect(await check({ sha: HEAD })).toMatchObject({ status: 'passed', summary: 'Passed with a warning: Soft', results: [{ outcome: 'warning' }] });
  });

  it('applies rules to the repositories and branches they name', async () => {
    await only({ kind: 'coverage', config: { minTotal: 99 }, scope: { repos: ['https://github.com/acme/shop'], branches: ['release/*'], services: [], envs: [] } });
    expect(await check({ sha: HEAD, branch: 'feature' })).toMatchObject({ status: 'passed', results: [], summary: 'No rule applies here' });
    expect(await check({ sha: HEAD, branch: 'release/2' })).toMatchObject({ status: 'failed' });
    expect(await check({ repo: 'acme/other', sha: HEAD, branch: 'release/2' })).toMatchObject({ results: [] });
  });

  it('fails on new test failures but not on ones the base has too', async () => {
    const junit = (sha: string, branch: string, failing: string[]) =>
      h.send(
        'POST',
        `/intake/v1/ci/junit?repository_url=${encodeURIComponent(REPO)}&sha=${sha}&branch=${branch}`,
        `<testsuite name="shop">${['a', 'b', 'c'].map((n) => `<testcase name="${n}" classname="cart">${failing.includes(n) ? '<failure message="no"/>' : ''}</testcase>`).join('')}</testsuite>`,
        { headers: { 'content-type': 'application/xml' } },
      );
    expect((await junit(BASE, 'main', ['a'])).statusCode).toBe(202);
    expect((await junit(HEAD, 'feature', ['a'])).statusCode).toBe(202);
    await only({ kind: 'tests', config: {} });
    expect(await check({ sha: HEAD, base: BASE, branch: 'feature' })).toMatchObject({ status: 'passed' });
    await only({ kind: 'tests', config: { onlyNew: false, ignoreKnownFlaky: false } });
    expect(await check({ sha: HEAD, base: BASE, branch: 'feature' })).toMatchObject({ status: 'failed' });
    const worse = shaOf('worse');
    await junit(worse, 'feature', ['a', 'b']);
    await only({ kind: 'tests', config: {} });
    const run = await check({ sha: worse, base: BASE, branch: 'feature' });
    expect(run).toMatchObject({ status: 'failed' });
    expect(run.results[0]!.items.join()).toContain('b');
  });

  it('waits for synthetic tests that CI started', async () => {
    await only({ kind: 'synthetics', name: 'Synthetics' });
    const [batch] = await ctx().db.insert(syntheticBatches).values({ metadata: { commit: HEAD, repository: REPO } }).returning();
    await ctx().db.insert(syntheticRuns).values({ batchId: batch!.id, testName: 'Checkout', testType: 'browser', locationId: 'default', trigger: 'ci', status: 'running' } as never);
    const open = await check({ sha: HEAD });
    expect(open).toMatchObject({ status: 'running', results: [{ outcome: 'waiting' }], finishedAt: null });
    await ctx().db.update(syntheticRuns).set({ status: 'failed', message: 'No button "Pay"' }).where(eq(syntheticRuns.batchId, batch!.id));
    await ctx().db.update(syntheticBatches).set({ status: 'failed' }).where(eq(syntheticBatches.id, batch!.id));
    const done = await h.api<GateRun>('GET', `/quality/runs/${open.id}`);
    expect(done).toMatchObject({ status: 'failed', summary: 'Failed: Synthetics' });
    expect(done.results[0]).toMatchObject({ items: ['Checkout: No button "Pay"'], link: `/synthetics/ci/${batch!.id}` });
  });

  it('watches a deployment and starts the rollback when a monitor goes down', async () => {
    const mk = (name: string, status: string) =>
      ctx()
        .db.insert(monitors)
        .values({ name, type: 'http', config: { url: 'https://shop.test' }, tags: ['service:shop'], status, lastMessage: 'HTTP 500' } as never)
        .returning();
    const [old] = await mk('Old trouble', 'down');
    const [fine] = await mk('Checkout page', 'up');
    const saved = await h.api<Json>('POST', '/workflows', {
      name: 'Roll back',
      definition: { trigger: { type: 'manual', inputs: [] }, steps: [{ id: 'note', kind: 'action', name: 'Note', action: 'util.log', inputs: { message: 'Back from {{ trigger.gate.version }} of {{ trigger.gate.service }}' } }] },
    });
    const workflowId: string = saved.workflow?.id ?? saved.id;
    await only({ kind: 'monitors', name: 'Monitors stay quiet', stage: 'deployment', watchMinutes: 10, workflowId, scope: { repos: [], branches: [], services: ['shop'], envs: ['prod'] } });
    const now = Date.now();
    const deploy = (env: string, version: string, sha = HEAD) =>
      h.send('POST', '/intake/v1/deployments', JSON.stringify({ id: `${env}-${version}`, service: 'shop', env, version, repository: REPO, sha, status: 'success', started_at: iso(now - MIN), finished_at: iso(now) }), { headers: { 'content-type': 'application/json' } });
    expect((await deploy('prod', '1.2.0')).statusCode).toBe(202);
    expect((await deploy('staging', '1.2.0')).statusCode).toBe(202);
    expect(await watchDeployments(ctx(), now)).toBe(1);
    expect(await watchDeployments(ctx(), now)).toBe(0);
    const list = async () => (await h.api<{ items: GateRun[] }>('GET', '/quality/runs?stage=deployment')).items;
    expect(await list()).toEqual([expect.objectContaining({ status: 'running', service: 'shop', env: 'prod', version: '1.2.0', source: 'automatic', results: [expect.objectContaining({ outcome: 'waiting' })] })]);
    await ctx().db.update(monitors).set({ status: 'down' }).where(eq(monitors.id, fine!.id));
    await advanceOpenRuns(ctx(), now + 2 * MIN);
    const [run] = await list();
    expect(run).toMatchObject({ status: 'failed', results: [{ outcome: 'failed', items: ['Checkout page: HTTP 500'] }] });
    const events = await ctx().db.select().from(changeEvents).where(eq(changeEvents.source, 'quality-gates'));
    expect(events.map((e) => e.title)).toEqual(['Quality gate failed: shop 1.2.0 in prod']);
    expect(run!.workflowRuns).toEqual([{ workflowId, name: 'Roll back', runId: expect.any(String) }]);
    await vi.waitFor(async () => {
      const [r] = await ctx().db.select().from(workflowRuns).where(eq(workflowRuns.workflowId, workflowId));
      expect(r).toMatchObject({ status: 'succeeded' });
      expect(JSON.stringify(await h.api('GET', `/workflow-runs/${r!.id}`).catch(() => h.api('GET', `/workflows/runs/${r!.id}`)))).toContain('Back from 1.2.0 of shop');
    }, 8000);
    // Ends well when nothing new breaks until the time is over.
    await deploy('prod', '1.2.1', shaOf('next'));
    await watchDeployments(ctx(), now + 3 * MIN);
    await advanceOpenRuns(ctx(), now + 14 * MIN);
    expect((await list())[0]).toMatchObject({ version: '1.2.1', status: 'passed', results: [{ outcome: 'passed', summary: 'No new alert; 2 of 2 monitors were alerting before the deployment' }] });
    expect(old!.id).toBeTruthy();
  });

  it('validates rules and who may change them', async () => {
    const bad = async (body: Json) => (await h.apiRaw('POST', '/quality/rules', { name: 'x', ...body })).statusCode;
    expect(await bad({ kind: 'coverage', stage: 'build', config: {} })).toBe(400);
    expect(await bad({ kind: 'coverage', stage: 'deployment', config: { minTotal: 5 } })).toBe(400);
    expect(await bad({ kind: 'version', stage: 'deployment', config: { errors: false, latency: false } })).toBe(400);
    const viewer = await h.addUser('Vera', 'viewer');
    expect((await h.apiRaw('POST', '/quality/rules', { name: 'x', kind: 'tests', stage: 'build' }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', '/quality/rules', undefined, viewer.cookie)).statusCode).toBe(200);
  });

  it('keeps the totals of old reports but not their lines', async () => {
    await ctx().db.update(coverageReports).set({ createdAt: new Date(Date.now() - 40 * DAY), updatedAt: new Date(Date.now() - 40 * DAY) }).where(eq(coverageReports.sha, HEAD));
    await cleanCoverage(ctx());
    const [row] = await ctx().db.select().from(coverageReports).where(eq(coverageReports.sha, HEAD)).limit(1);
    const parts = await ctx().db.select().from(coverageParts).where(eq(coverageParts.reportId, row!.id));
    expect(parts.length).toBeGreaterThan(0);
    const d = await h.api<CoverageDetail>('GET', `/quality/coverage/${row!.id}`);
    expect(d.lines).toBeGreaterThan(0);
  });
});
