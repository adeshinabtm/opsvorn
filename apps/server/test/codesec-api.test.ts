// Code security over HTTP: the findings lifecycle, the pull request gate, roles, upload validation,
// secret masking end to end, runtime context from APM, paging, SARIF import/export and opsvorn-scan.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { UPLOAD_BODY_LIMIT } from '../src/api/codesec';
import { alerts, codesecFindingEvents, codesecFindings, codesecScans } from '../src/db/schema';
import { evaluateRule } from '../src/quality/evaluate';
import { alertDedupKey, runFindingAlerts } from '../src/security/code/alerting';
import { fromTarball } from '../src/security/code/files';
import { expireIgnores } from '../src/security/code/lifecycle';
import { drainScans } from '../src/security/code/scan';
import type { CodeFindingDetail, CodeFindingsPage, CodeFindingSummary, CodeScanSubmitResult, GateResult } from '../src/shared/codesec';
import { writeSpans } from '../src/telemetry/traces/store';
import { bootApm, hexId, type Session, span } from './apm-fixtures';
import { JS_CASES, makeRand } from './codesec-fixtures';

const P = '/code-security';
const sample = (rule: string) => JS_CASES.find((c) => c.rule === rule)!;
const SQLI = sample('js.sql-injection');
const SSRF = sample('js.ssrf');
const WEAK_HASH = sample('js.weak-hash');
const sha = () => hexId(40);

let s: Session;

beforeAll(async () => {
  s = await bootApm();
});

afterAll(async () => {
  if (!s) return;
  await drainScans(s.opsvorn.ctx);
  await s.opsvorn.close();
});

/** Uploads a file map and waits for the scan and its gate. */
async function scan(body: Record<string, unknown>, cookie?: string): Promise<CodeScanSubmitResult> {
  const res = await s.call('POST', `${P}/scans`, { body: { wait: true, ...body }, cookie });
  expect(res.statusCode, res.body).toBe(200);
  const out = res.json() as CodeScanSubmitResult;
  expect(out.scans.map((x) => x.status)).toEqual(out.scans.map(() => 'completed'));
  return out;
}

async function findingsOf(repoId: string, query = ''): Promise<CodeFindingSummary[]> {
  const page = (await s.ok('GET', `${P}/findings?repo=${repoId}${query ? `&${query}` : ''}`)) as CodeFindingsPage;
  return page.items;
}

const detail = (id: string) => s.ok<CodeFindingDetail>('GET', `${P}/findings/${id}`);

describe('findings lifecycle', () => {
  it('tracks a finding through new, open, fixed, reopened, ignored and expired', async () => {
    const repo = 'acme/checkout';
    const vuln = { 'src/search.js': SQLI.vuln };
    const first = await scan({ repo, branch: 'main', commit: sha(), files: vuln });
    const repoId = first.scans[0]!.repoId;
    expect(first.scans[0]).toMatchObject({ repo, branch: 'main', kind: 'sast', tool: 'opsvorn', counts: { total: 1, new: 1 } });
    expect(first.gate).toMatchObject({ status: 'failed', conclusion: 'failure' });

    const all = () => findingsOf(repoId, 'state=all');
    let [f] = await all();
    expect(f).toMatchObject({ ruleId: 'js.sql-injection', severity: 'critical', state: 'new', path: 'src/search.js', line: 3, cwe: ['CWE-89'], repo, branch: 'main' });

    await scan({ repo, branch: 'main', commit: sha(), files: vuln });
    [f] = await all();
    expect(f!.state).toBe('open');

    const fixedScan = await scan({ repo, branch: 'main', commit: sha(), files: { 'src/search.js': SQLI.safe![0]! } });
    expect(fixedScan.scans[0]!.counts).toMatchObject({ total: 0, fixed: 1 });
    expect(fixedScan.gate).toMatchObject({ status: 'passed', conclusion: 'success' });
    [f] = await all();
    expect(f!.state).toBe('fixed');
    expect(f!.fixedAt).toBeTruthy();
    expect(await findingsOf(repoId)).toEqual([]);

    await scan({ repo, branch: 'main', commit: sha(), files: vuln });
    [f] = await all();
    expect(f).toMatchObject({ state: 'reopened', fixedAt: null });

    const id = f!.id;
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const ignored = await s.ok<CodeFindingDetail>('PATCH', `${P}/findings/${id}`, { body: { ignore: { reason: 'accepted_risk', comment: 'Behind the WAF', until } } });
    expect(ignored).toMatchObject({ state: 'ignored', ignoreReason: 'accepted_risk', ignoreComment: 'Behind the WAF' });
    expect(Date.parse(ignored.ignoredUntil!)).toBe(Date.parse(until));
    expect((await s.call('PATCH', `${P}/findings/${id}`, { body: { ignore: { reason: 'accepted_risk', until: '2001-01-01T00:00:00Z' } } })).statusCode).toBe(400);
    expect((await s.call('PATCH', `${P}/findings/${id}`, { body: { ignore: { reason: 'because' } } })).statusCode).toBe(400);
    expect((await s.call('PATCH', `${P}/findings/${id}`, { body: {} })).statusCode).toBe(400);

    // Ignored findings do not fail the gate of the next scan.
    const quiet = await scan({ repo, branch: 'main', commit: sha(), files: vuln });
    expect(quiet.gate?.status).toBe('passed');

    expect(await expireIgnores(s.opsvorn.ctx, new Date(Date.now() + 2 * 86_400_000))).toBe(1);
    expect(await detail(id)).toMatchObject({ state: 'open', ignoreReason: null, ignoredUntil: null });

    const comment = await s.call('POST', `${P}/findings/${id}/comments`, { body: { text: 'Use a parameterized query' } });
    expect(comment.statusCode).toBe(201);
    expect(comment.json()).toMatchObject({ kind: 'comment', note: 'Use a parameterized query', actor: 'Olive Owner' });

    const rita = await s.addUser('Rita', 'responder');
    expect(await s.ok('PATCH', `${P}/findings`, { body: { ids: [id], assigneeId: rita.id, severity: 'high' } })).toEqual({ updated: 1 });
    // A manual severity survives later scans.
    await scan({ repo, branch: 'main', commit: sha(), files: vuln });
    const after = await detail(id);
    expect(after).toMatchObject({ assigneeId: rita.id, assigneeName: 'Rita', severity: 'high', state: 'open' });
    expect(after.flow[0]).toMatchObject({ kind: 'source', line: 2 });
    expect(after.flow.at(-1)).toMatchObject({ kind: 'sink', line: 3 });
    expect(after.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['created', 'fixed', 'reopened', 'ignored', 'expired', 'comment', 'assigned', 'severity']));
    expect((await findingsOf(repoId, `assignee=${rita.id}`)).map((x) => x.id)).toEqual([id]);
  });

  it('fails the pull request gate on a new high finding with a check run and a comment', async () => {
    const repo = 'acme/storefront';
    const base = sha();
    const head = sha();
    const files = { 'src/search.js': SQLI.safe![0]! };
    await scan({ repo, branch: 'main', commit: base, files });
    const ssrfOpen = async () => ((await s.ok('GET', `${P}/rules`)).items as Array<{ id: string; openFindings?: number }>).find((r) => r.id === 'js.ssrf')?.openFindings;
    const openBefore = await ssrfOpen();
    const res = await scan({ repo, branch: 'feature/webhooks', commit: head, pr: 482, prTitle: 'Add a webhook tester', baseCommit: base, files: { ...files, 'src/webhooks.js': SSRF.vuln } });
    const gate = res.gate as GateResult;
    expect(gate).toMatchObject({ status: 'failed', conclusion: 'failure', repo, commit: head, pr: 482, baseline: { branch: 'main', commit: base } });
    expect(gate.counts.new.high).toBe(1);
    expect(gate.violations).toEqual([expect.objectContaining({ ruleId: 'js.ssrf', severity: 'high', path: 'src/webhooks.js', line: 3 })]);
    expect(gate.checkRun).toMatchObject({ head_sha: head, status: 'completed', conclusion: 'failure' });
    expect(gate.checkRun.output.annotations).toEqual([expect.objectContaining({ path: 'src/webhooks.js', start_line: 3, annotation_level: 'failure' })]);
    expect(gate.comment).toMatch(/: failed/);
    expect(gate.comment).toContain('`src/webhooks.js:3`');

    expect(await s.ok('GET', `${P}/gate?repo=${repo}&commit=${head}&pr=482`)).toMatchObject({ status: 'failed', commit: head, pr: 482 });
    // A per-request policy overrides the server's.
    expect(await s.ok('POST', `${P}/gate`, { body: { repo, commit: head, pr: 482, policy: { failOn: ['critical'] } } })).toMatchObject({ status: 'passed', conclusion: 'success' });
    expect(await s.ok('GET', `${P}/gate?repo=${repo}&commit=${sha()}`)).toMatchObject({ status: 'pending', conclusion: 'neutral' });
    expect((await s.call('GET', `${P}/gate?repo=${repo}&commit=not-a-sha`)).statusCode).toBe(400);

    // The finding belongs to the pull request branch; the default branch stays clean.
    const repoId = res.scans[0]!.repoId;
    expect(await findingsOf(repoId, 'branch=main')).toEqual([]);
    expect((await findingsOf(repoId, 'branch=feature/webhooks')).map((f) => f.introducedIn)).toEqual([{ pr: 482, commit: head, branch: 'feature/webhooks' }]);
    const detailRepo = await s.ok('GET', `${P}/repos/${repoId}`);
    expect(detailRepo.pulls).toEqual([expect.objectContaining({ pr: 482, title: 'Add a webhook tester', newFindings: 1, gate: expect.objectContaining({ status: 'failed' }) })]);
    // Rule counts follow the findings list: default branches only.
    expect(await ssrfOpen()).toBe(openBefore);
  });
});

describe('access and validation', () => {
  it('enforces roles on uploads, triage, settings and local scans', async () => {
    const viewer = await s.addUser('Vera', 'viewer');
    const responder = await s.addUser('Ron', 'responder');
    const admin = await s.addUser('Ada', 'admin');
    const body = { repo: 'acme/rbac', branch: 'main', files: { 'src/a.js': 'export const a = 1;\n' } };
    expect((await s.call('POST', `${P}/scans`, { body, cookie: null })).statusCode).toBe(401);
    expect((await s.call('GET', `${P}/overview`, { cookie: null })).statusCode).toBe(401);
    expect((await s.call('POST', `${P}/scans`, { body, cookie: viewer.cookie })).statusCode).toBe(403);
    await scan(body, responder.cookie);
    expect((await s.call('GET', `${P}/overview`, { cookie: viewer.cookie })).statusCode).toBe(200);
    expect((await s.call('POST', `${P}/gate`, { body: { repo: 'acme/rbac', commit: sha() }, cookie: viewer.cookie })).statusCode).toBe(200);
    const fake = '00000000-0000-4000-8000-000000000000';
    expect((await s.call('PATCH', `${P}/findings`, { body: { ids: [fake], assigneeId: null }, cookie: viewer.cookie })).statusCode).toBe(403);
    expect((await s.call('POST', `${P}/findings/${fake}/comments`, { body: { text: 'hi' }, cookie: viewer.cookie })).statusCode).toBe(403);
    expect((await s.call('PUT', `${P}/settings`, { body: { sla: { critical: 5 } }, cookie: responder.cookie })).statusCode).toBe(403);
    expect((await s.call('POST', `${P}/scans/local`, { body: { repo: 'acme/rbac', path: '/srv' }, cookie: responder.cookie })).statusCode).toBe(403);
    expect((await s.call('PUT', `${P}/settings`, { body: { sla: { critical: 5 } }, cookie: admin.cookie })).json()).toMatchObject({ sla: { critical: 5, high: 30 } });
    expect((await s.call('PUT', `${P}/settings`, { body: { sla: { critical: 7 }, unknown: true }, cookie: admin.cookie })).statusCode).toBe(400);
    // Local scans are off unless OPSVORN_CODESEC_LOCAL_ROOTS is set.
    expect((await s.call('POST', `${P}/scans/local`, { body: { repo: 'acme/rbac', path: '/srv' }, cookie: admin.cookie })).statusCode).toBe(403);
    await s.ok('PUT', `${P}/settings`, { body: { sla: { critical: 7 } } });
  });

  it('rejects invalid uploads with clear errors', async () => {
    const upload = (url: string, payload: Buffer | string, type: string, cookie: string | null = s.cookie) =>
      s.opsvorn.app.inject({ method: 'POST', url: `/api/v1${P}${url}`, payload, headers: { 'content-type': type, ...(cookie ? { cookie } : {}) } });

    const garbage = await upload('/scans/tarball?repo=acme/broken', Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.from('definitely not gzip')]), 'application/gzip');
    expect(garbage.statusCode).toBe(400);
    expect(garbage.json().error).toBe('Invalid archive: invalid gzip data');
    expect((await upload('/scans/tarball?repo=acme/broken', 'plain text', 'text/plain')).statusCode).toBe(400);
    // Uploads authenticate before reading the body, and the body is capped.
    expect((await upload('/scans/tarball?repo=acme/broken', Buffer.alloc(1024), 'application/gzip', null)).statusCode).toBe(401);
    expect((await upload('/scans/tarball?repo=acme/broken', Buffer.alloc(UPLOAD_BODY_LIMIT + 1), 'application/gzip')).statusCode).toBe(413);

    const badSarif = await s.call('POST', `${P}/sarif?repo=acme/broken`, { body: { version: '2.1.0', runs: [{ results: [{}] }] } });
    expect(badSarif.statusCode).toBe(400);
    expect(badSarif.json().errors.length).toBeGreaterThan(0);
    expect((await s.call('POST', `${P}/sarif?repo=acme/broken`, { body: { hello: 'world' } })).statusCode).toBe(400);

    const files = { 'src/a.js': 'export const a = 1;\n' };
    const badCommit = await s.call('POST', `${P}/scans`, { body: { repo: 'acme/broken', commit: 'HEAD~1', files } });
    expect(badCommit.statusCode).toBe(400);
    expect(badCommit.json().error).toMatch(/commit must be a hexadecimal commit SHA/);
    expect((await s.call('POST', `${P}/scans`, { body: { repo: '', files } })).statusCode).toBe(400);
    expect((await s.call('POST', `${P}/scans`, { body: { repo: 'acme/broken', files: { 'logo.png': '\u0000\u0001' } } })).statusCode).toBe(400);
    expect((await s.call('GET', `${P}/findings?severity=urgent`)).statusCode).toBe(400);
    expect((await s.call('GET', `${P}/findings?state=closed`)).statusCode).toBe(400);
  });
});

describe('secrets', () => {
  it('never stores or returns the raw value of a leaked secret', async () => {
    const r = makeRand(2024);
    const key = `sk_${'live'}_${r(24)}`;
    const hidden = key.slice(8, -4);
    const res = await scan({ repo: 'acme/billing', branch: 'main', commit: sha(), files: { 'src/billing.js': `const stripe = require('stripe')('${key}');\nmodule.exports = stripe;\n` } });
    const repoId = res.scans[0]!.repoId;
    expect(res.gate).toMatchObject({ status: 'failed', counts: { newSecrets: 1 } });
    const [f] = await findingsOf(repoId, 'kind=secret');
    expect(f!.secret).toMatchObject({ detector: 'stripe-secret-key', length: key.length });
    const preview = f!.secret!.preview;
    expect(preview.startsWith('sk_')).toBe(true);
    expect(preview.endsWith(`…${key.slice(-4)}`)).toBe(true);
    const one = await detail(f!.id);
    expect(one.snippet).toContain(preview);
    expect(one.excerpt!.lines.join('\n')).toContain(preview);

    const secrets = await s.ok('GET', `${P}/secrets`);
    expect(secrets.items).toEqual([expect.objectContaining({ hash: f!.secret!.hash, preview, active: true, repos: ['acme/billing'] })]);
    const sarif = await s.call('GET', `${P}/sarif?repo=${repoId}`);
    const bodies = [
      JSON.stringify(res),
      JSON.stringify(one),
      JSON.stringify(secrets),
      sarif.body,
      (await s.call('GET', `${P}/findings?repo=${repoId}`)).body,
      (await s.call('GET', `${P}/overview`)).body,
      (await s.call('GET', `${P}/repos/${repoId}`)).body,
      (await s.call('GET', `${P}/scans?repo=${repoId}`)).body,
      (await s.call('GET', `${P}/findings?secret=${f!.secret!.hash}`)).body,
      JSON.stringify(await s.opsvorn.ctx.db.select().from(codesecFindings)),
      JSON.stringify(await s.opsvorn.ctx.db.select().from(codesecFindingEvents)),
      JSON.stringify(await s.opsvorn.ctx.db.select().from(codesecScans)),
    ];
    for (const b of bodies) {
      expect(b).not.toContain(key);
      expect(b).not.toContain(hidden);
    }
    expect(sarif.body).toContain(preview);
  });
});

describe('runtime context and paging', () => {
  it('marks findings in routes that receive production traffic as reachable', async () => {
    const res = await scan({ repo: 'acme/shop', branch: 'main', commit: sha(), files: { 'src/search.js': SQLI.vuln, 'src/digest.js': WEAK_HASH.vuln } });
    const repoId = res.scans[0]!.repoId;
    const before = await findingsOf(repoId);
    expect(before.map((f) => f.ruleId).sort()).toEqual(['js.sql-injection', 'js.weak-hash']);
    expect(before.every((f) => !f.production?.reachable)).toBe(true);

    const startUs = (Date.now() - 10 * 60_000) * 1000;
    const traffic = Array.from({ length: 30 }, (_, i) => span({ service: 'shop-api', kind: 'server', name: 'GET /search', resource: 'GET /search', env: 'prod', startUs: startUs + i * 1000 }));
    await writeSpans(s.opsvorn.ctx, traffic);
    await s.ok('PATCH', `${P}/repos/${repoId}`, { body: { services: ['shop-api'] } });
    const out = await s.ok('POST', `${P}/repos/${repoId}/context`);
    expect(out.result).toMatchObject({ services: ['shop-api'], reachable: 1 });

    const reachable = await findingsOf(repoId, 'reachable=true');
    expect(reachable.map((f) => f.ruleId)).toEqual(['js.sql-injection']);
    expect(reachable[0]!.production).toMatchObject({ reachable: true, matched: 'route', route: { method: 'GET', path: '/search', file: 'src/search.js' }, service: 'shop-api', resource: 'GET /search', env: 'prod' });
    expect(reachable[0]!.production!.requestsPerDay).toBeGreaterThan(0);
    const sqliBefore = before.find((f) => f.ruleId === 'js.sql-injection')!;
    expect(reachable[0]!.priority).toBeGreaterThan(sqliBefore.priority);
    const weak = (await findingsOf(repoId)).find((f) => f.ruleId === 'js.weak-hash')!;
    expect(weak.production).toMatchObject({ reachable: false, services: ['shop-api'] });
    // The production-only gate policy counts only the reachable finding.
    const gate = await s.ok<GateResult>('POST', `${P}/gate`, { body: { repo: 'acme/shop', commit: res.scans[0]!.commit, policy: { failOn: ['critical', 'high', 'medium'], productionOnly: true } } });
    expect(gate.violations.map((v) => [v.ruleId, v.reachable])).toEqual([['js.sql-injection', true]]);
  });

  it('pages the on-call service once per finding and resolves the alert when the code is fixed', async () => {
    const service = await s.ok('POST', '/services', { body: { name: 'Checkout on-call' } });
    await s.ok('PUT', `${P}/settings`, { body: { alert: { enabled: true, mode: 'page', minSeverity: 'critical', productionOnly: false, serviceId: service.id } } });
    try {
      const repo = 'acme/paging';
      const res = await scan({ repo, branch: 'main', commit: sha(), files: { 'src/search.js': SQLI.vuln } });
      const repoId = res.scans[0]!.repoId;
      const [f] = await findingsOf(repoId);
      const dedupKey = alertDedupKey({ repoId, fingerprint: f!.fingerprint });
      expect(dedupKey).toBe(`codesec:${repoId}:${f!.fingerprint}`);
      const rows = () => s.opsvorn.ctx.db.select().from(alerts).where(eq(alerts.dedupKey, dedupKey));
      let list = await rows();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ serviceId: service.id, source: 'codesec', status: 'triggered', severity: 'critical' });
      expect(list[0]!.summary).toContain('SQL injection in acme/paging (src/search.js:3)');
      expect(list[0]!.details).toContain(`http://opsvorn.test/code-security/findings/${f!.id}`);

      expect(await runFindingAlerts(s.opsvorn.ctx)).toMatchObject({ paged: 0 });
      await scan({ repo, branch: 'main', commit: sha(), files: { 'src/search.js': SQLI.vuln } });
      expect(await rows()).toHaveLength(1);
      expect((await detail(f!.id)).events.filter((e) => e.kind === 'alerted')).toHaveLength(1);

      await scan({ repo, branch: 'main', commit: sha(), files: { 'src/search.js': SQLI.safe![0]! } });
      list = await rows();
      expect(list.map((a) => a.status)).toEqual(['resolved']);
    } finally {
      await s.ok('PUT', `${P}/settings`, { body: { alert: { enabled: false } } });
    }
  });
});

describe('SARIF', () => {
  const RULE = 'javascript.express.security.audit.xss.direct-response-write';
  const semgrep = (line: number) => ({
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Semgrep OSS',
            rules: [{ id: RULE, defaultConfiguration: { level: 'error' }, properties: { tags: ['CWE-79: Improper Neutralization of Input During Web Page Generation', 'OWASP-A03:2021 - Injection'] } }],
          },
        },
        results: [
          {
            ruleId: RULE,
            message: { text: 'User input flows into a direct response write.' },
            locations: [{ physicalLocation: { artifactLocation: { uri: 'src/hello.js' }, region: { startLine: line, snippet: { text: "  res.send('<h1>Hello ' + req.query.name + '</h1>');" } } } }],
          },
        ],
      },
    ],
  });

  it('imports logs from other scanners and exports SARIF 2.1.0', async () => {
    const commit = sha();
    const res = await s.call('POST', `${P}/sarif?repo=acme/sarif&branch=main&commit=${commit}&wait=1`, { body: semgrep(2) });
    expect(res.statusCode, res.body).toBe(200);
    const out = res.json() as CodeScanSubmitResult;
    expect(out.scans).toEqual([expect.objectContaining({ kind: 'sarif', tool: 'semgrep', status: 'completed' })]);
    const repoId = out.scans[0]!.repoId;
    const [f] = await findingsOf(repoId, 'tool=semgrep');
    expect(f).toMatchObject({ ruleId: RULE, tool: 'semgrep', severity: 'high', cwe: ['CWE-79'], owasp: 'A03', path: 'src/hello.js', line: 2, state: 'new' });
    // What a quality gate says about this commit.
    const gate = (config: object, at = commit) =>
      evaluateRule(s.opsvorn.ctx, { kind: 'code_security', config } as never, {
        subject: { repo: 'acme/sarif', sha: at, branch: 'main', base: null, pr: null, service: null, env: null, version: null },
        startedAt: Date.now(),
        now: Date.now(),
      });
    expect(await gate({})).toMatchObject({ outcome: 'failed', summary: 'New findings: 1 high', items: [expect.stringContaining('src/hello.js:2')] });
    expect(await gate({ severities: ['critical'] })).toMatchObject({ outcome: 'passed', summary: 'No new critical findings', items: [] });
    expect(await gate({}, sha())).toMatchObject({ outcome: 'no_data' });

    // A gzipped upload (as opsvorn-scan sends) of the same result keeps the finding open.
    const gz = await s.opsvorn.app.inject({
      method: 'POST',
      url: `/api/v1${P}/sarif?repo=acme/sarif&branch=main&commit=${sha()}&wait=1`,
      payload: gzipSync(JSON.stringify(semgrep(2))),
      headers: { cookie: s.cookie, 'content-type': 'application/gzip' },
    });
    expect(gz.statusCode, gz.body).toBe(200);
    expect((await findingsOf(repoId)).map((x) => [x.id, x.state])).toEqual([[f!.id, 'open']]);

    const exported = await s.call('GET', `${P}/sarif?repo=${repoId}`);
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-type']).toMatch(/^application\/sarif\+json/);
    expect(exported.headers['content-disposition']).toContain('acme-sarif.sarif');
    const doc = JSON.parse(exported.body);
    expect(doc.version).toBe('2.1.0');
    const results = doc.runs.flatMap((r: { results: Array<{ ruleId: string; partialFingerprints: Record<string, string> }> }) => r.results);
    expect(results).toEqual([expect.objectContaining({ ruleId: RULE, level: 'error', partialFingerprints: expect.objectContaining({ 'opsvorn/v1': f!.fingerprint }) })]);
  });
});

// ---------------------------------------------------------------- opsvorn-scan

interface ScanCli {
  main(argv: string[], env: Record<string, string | undefined>): Promise<number>;
  parseArgs(argv: string[]): Record<string, unknown>;
  detectMeta(root: string, opts: Record<string, unknown>, env: Record<string, string | undefined>): Record<string, unknown>;
  tar(entries: Array<{ path: string; data: Buffer }>): Buffer;
  parseRemote(remote: string | null): { name: string | null; url: string | null };
  globToRegExp(glob: string): RegExp;
  EXIT: Record<'passed' | 'failed' | 'usage' | 'error', number>;
}

describe('opsvorn-scan', () => {
  const CLI_URL = new URL('../../../tools/opsvorn-scan/opsvorn-scan.mjs', import.meta.url).href;
  const results = fileURLToPath(new URL('../test-results/', import.meta.url));
  const dir = join(results, `codesec-cli-${process.pid}`);
  const saved = { ceiling: process.env.GIT_CEILING_DIRECTORIES, roots: process.env.OPSVORN_CODESEC_LOCAL_ROOTS };
  let cli: ScanCli;
  let env: Record<string, string>;

  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };

  /** Runs the CLI in-process, capturing what it prints. */
  async function run(argv: string[], runEnv: Record<string, string | undefined> = env) {
    let stdout = '';
    let stderr = '';
    const capture = (sink: 'out' | 'err') =>
      ((chunk: string | Uint8Array) => {
        if (sink === 'out') stdout += String(chunk);
        else stderr += String(chunk);
        return true;
      }) as typeof process.stdout.write;
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(capture('out'));
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(capture('err'));
    try {
      const code = await cli.main(argv, runEnv);
      return { code, stdout, stderr };
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  }

  beforeAll(async () => {
    cli = (await import(/* @vite-ignore */ CLI_URL)) as ScanCli;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // The fixture is not a git checkout: stop git from finding the worktree above it (opsvorn-scan walks the directory).
    process.env.GIT_CEILING_DIRECTORIES = results.replace(/\/+$/, '');
    await s.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = s.opsvorn.app.server.address() as AddressInfo;
    const { token } = await s.ok('POST', '/api-keys', { body: { name: 'CI', role: 'responder' } });
    env = { OPSVORN_URL: `http://127.0.0.1:${port}`, OPSVORN_API_KEY: token };
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const [name, value] of [
      ['GIT_CEILING_DIRECTORIES', saved.ceiling],
      ['OPSVORN_CODESEC_LOCAL_ROOTS', saved.roots],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('parses arguments, remotes and globs', () => {
    expect(cli.parseArgs(['src', '--history', '--exclude', 'fixtures/**', '--fail-on=critical,high', '--no-wait'])).toMatchObject({
      paths: ['src'],
      history: 200,
      exclude: ['fixtures/**'],
      failOn: 'critical,high',
      noWait: true,
    });
    expect(cli.parseArgs(['--history', '50'])).toMatchObject({ history: 50, paths: [] });
    expect(() => cli.parseArgs(['--bogus'])).toThrow(/Unknown option --bogus/);
    expect(() => cli.parseArgs(['--repo'])).toThrow(/--repo needs a value/);
    expect(() => cli.parseArgs(['a', 'b'])).toThrow(/at most one path/);
    expect(cli.parseRemote('git@github.com:acme/checkout.git')).toEqual({ name: 'acme/checkout', url: 'https://github.com/acme/checkout' });
    expect(cli.parseRemote(`https://ci:${'tok'}en@gitlab.example.com/group/sub/app.git`)).toEqual({ name: 'group/sub/app', url: 'https://gitlab.example.com/group/sub/app' });
    expect(cli.globToRegExp('fixtures/**').test('fixtures/a/b.js')).toBe(true);
    expect(cli.globToRegExp('fixtures/**').test('src/fixtures/b.js')).toBe(false);
    expect(cli.globToRegExp('*.test.js').test('src/deep/a.test.js')).toBe(true);
  });

  it('reports on the pull request head commit in GitHub Actions', () => {
    const head = sha();
    const event = join(dir, 'event.json');
    writeFileSync(
      event,
      JSON.stringify({ pull_request: { number: 482, title: 'Add a webhook tester', head: { sha: head, ref: 'feature/webhooks' }, base: { sha: sha(), ref: 'main' } }, repository: { default_branch: 'main' } }),
    );
    const meta = cli.detectMeta(dir, {}, { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'acme/checkout', GITHUB_SHA: sha(), GITHUB_REF: 'refs/pull/482/merge', GITHUB_EVENT_PATH: event });
    expect(meta).toMatchObject({ repo: 'acme/checkout', url: 'https://github.com/acme/checkout', commit: head, branch: 'feature/webhooks', pr: 482, baseBranch: 'main', defaultBranch: 'main', prTitle: 'Add a webhook tester' });
    expect(() => cli.detectMeta(dir, { commit: 'main' }, {})).toThrow(/Invalid commit/);
    expect(() => cli.detectMeta(dir, {}, {})).toThrow(/pass --repo owner\/name/);
    rmSync(event);
  });

  it('builds archives the server reads back, long paths and history included', () => {
    const long = `src/${'nested/'.repeat(20)}deep.js`;
    const entries = [
      { path: 'src/app.js', data: Buffer.from('export const app = 1;\n') },
      { path: long, data: Buffer.from('export const deep = 2;\n') },
      { path: '.opsvorn-scan/history.patch', data: Buffer.from('commit abc\n+const x = 1;\n') },
    ];
    const intake = fromTarball(gzipSync(cli.tar(entries)));
    expect(intake.files.map((f) => f.path).sort()).toEqual([long, 'src/app.js'].sort());
    expect(intake.files.find((f) => f.path === long)!.text).toBe('export const deep = 2;\n');
    expect(intake.history).toBe('commit abc\n+const x = 1;\n');
  });

  it('uploads a directory, waits for the gate and sets the exit code', async () => {
    write('src/search.js', SQLI.vuln);
    write('README.md', '# Shop\n');
    write('node_modules/left-pad/index.js', 'module.exports = (s) => eval(s);\n');
    const repo = ['--repo', 'acme/cli', '--branch', 'main'];

    const dry = await run([dir, ...repo, '--dry-run']);
    expect(dry.code).toBe(cli.EXIT.passed);
    expect(dry.stdout.trim().split('\n').sort()).toEqual(['README.md', 'src/search.js']);

    const c1 = sha();
    const failed = await run([dir, ...repo, '--commit', c1, '--format', 'json']);
    expect(failed.code, failed.stderr).toBe(cli.EXIT.failed);
    const gate = JSON.parse(failed.stdout) as GateResult;
    expect(gate).toMatchObject({ status: 'failed', repo: 'acme/cli', commit: c1 });
    expect(gate.violations.map((v) => v.ruleId)).toEqual(['js.sql-injection']);
    const [scanned] = (await s.ok('GET', `${P}/scans?commit=${c1}`)).items;
    expect(scanned).toMatchObject({ repo: 'acme/cli', source: 'cli', kind: 'sast', status: 'completed' });

    // Fixed, with a new medium finding below the server's gate.
    write('src/search.js', SQLI.safe![0]!);
    write('src/digest.js', WEAK_HASH.vuln);
    const c2 = sha();
    const passed = await run([dir, ...repo, '--commit', c2, '--format', 'json']);
    expect(passed.code, passed.stderr).toBe(cli.EXIT.passed);
    expect(JSON.parse(passed.stdout)).toMatchObject({ status: 'passed', counts: { fixed: 1, new: { medium: 1 } } });

    // A stricter policy from the command line (polled through POST /gate).
    const strict = await run([dir, ...repo, '--commit', sha(), '--fail-on', 'medium', '--all-findings', '--format', 'markdown']);
    expect(strict.code, strict.stderr).toBe(cli.EXIT.failed);
    expect(strict.stdout).toContain('Weak hash algorithm');
    expect((await run([dir, ...repo, '--commit', sha(), '--fail-on', 'medium', '--all-findings', '--no-fail', '--quiet'])).code).toBe(cli.EXIT.passed);

    const denied = await run([dir, ...repo, '--commit', sha(), '--format', 'json'], { ...env, OPSVORN_API_KEY: 'vgl_not-a-real-key' });
    expect(denied.code).toBe(cli.EXIT.error);
    expect(denied.stderr).toMatch(/HTTP 401/);
    expect((await run(['--bogus'])).code).toBe(cli.EXIT.usage);
    expect((await run([dir, ...repo], {})).code).toBe(cli.EXIT.usage);
    expect((await run([join(dir, 'missing')])).code).toBe(cli.EXIT.usage);
    expect((await run([dir, ...repo, '--fail-on', 'urgent', '--commit', sha()])).code).toBe(cli.EXIT.usage);
  });

  it('lets admins scan directories below OPSVORN_CODESEC_LOCAL_ROOTS', async () => {
    process.env.OPSVORN_CODESEC_LOCAL_ROOTS = dir;
    const inside = await s.call('POST', `${P}/scans/local`, { body: { repo: 'acme/local', branch: 'main', path: dir, wait: true } });
    expect(inside.statusCode, inside.body).toBe(200);
    const out = inside.json() as CodeScanSubmitResult;
    expect(out.scans[0]).toMatchObject({ source: 'local', status: 'completed' });
    expect((await findingsOf(out.scans[0]!.repoId)).map((f) => f.ruleId)).toEqual(['js.weak-hash']);
    expect((await s.call('POST', `${P}/scans/local`, { body: { repo: 'acme/local', path: results } })).statusCode).toBe(403);
    expect((await s.call('POST', `${P}/scans/local`, { body: { repo: 'acme/local', path: 'relative/dir' } })).statusCode).toBe(400);
  });
});
