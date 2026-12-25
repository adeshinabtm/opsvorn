// Autofix building blocks without a server: diffs, path mapping, the offline fixers, patch validation,
// the model's edit format, CI and revert detection, the policy and the session rules.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizePolicy } from '../src/autofix/connections';
import { applyDiff, countChanges, parseUnifiedDiff, PatchError, unifiedDiff } from '../src/autofix/diff';
import { addRetry, buildPatch, detectMigrations, guardJsLine, guardPython, parseNullAccess, runFixers, type FixChange, type FixInput } from '../src/autofix/fixers';
import { applyEdits } from '../src/autofix/llm';
import { median } from '../src/autofix/metrics';
import { deniedBy, mapToRepo, repoIndex, safeRepoPath } from '../src/autofix/paths';
import { isRevertOf, overallCi, scmClient, setAutofixFetch } from '../src/autofix/scm';
import { blockedReason, prBody, retrySteps } from '../src/autofix/sessions';
import { applyPayload, framesOf, repoTarget } from '../src/autofix/sources';
import { secretLines, validatePatch } from '../src/autofix/validate';
import { type AutofixEvidence, type AutofixFrame, defaultAutofixPolicy } from '../src/shared/autofix';
import type { WorkloadRecommendation } from '../src/shared/optimization';

const NOW = new Date('2026-12-11T10:00:00Z');

function evidence(p: Partial<AutofixEvidence>): AutofixEvidence {
  return {
    problem: 'exception',
    title: 'Problem',
    summary: '',
    service: 'checkout',
    env: 'prod',
    version: null,
    repo: 'acme/shop',
    ref: null,
    refKind: null,
    error: null,
    frames: [],
    variables: [],
    test: null,
    query: null,
    workload: null,
    finding: null,
    commits: [],
    traces: [],
    logs: [],
    items: [],
    sourceUrl: null,
    ...p,
  };
}

const frame = (path: string, line: number, column: number | null = null, fn: string | null = null): AutofixFrame => ({
  fn,
  file: path,
  line,
  column,
  inApp: true,
  path,
  mappedBy: 'exact',
  original: null,
  snippet: null,
});

const error = (type: string, message: string) => ({ type, message, stack: null, count: null, firstSeen: null, lastSeen: null });

const fixInput = (e: AutofixEvidence, files: Record<string, string>): FixInput => ({
  evidence: e,
  read: async (p) => files[p] ?? null,
  index: repoIndex(Object.keys(files)),
  policy: { pathMappings: [] },
  now: NOW,
});

const after = (changes: FixChange[] | undefined, path: string) => changes?.find((c) => c.path === path)?.after;

// ------------------------------------------------------------------------------------------ diffs

describe('unified diffs', () => {
  const before = ['import x from "x";', '', 'export function a() {', '  return 1;', '}', '', 'export function b() {', '  return 2;', '}', ''].join('\n');
  const changed = before.replace('return 2;', 'return 3;').replace('return 1;', 'return 1; // one');

  it('round-trips through apply, also when lines moved since', () => {
    const diff = unifiedDiff('src/a.ts', before, changed);
    expect(diff.startsWith('diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n')).toBe(true);
    expect(countChanges(before, changed)).toEqual({ additions: 2, deletions: 2 });
    expect(applyDiff(new Map([['src/a.ts', before]]), diff).get('src/a.ts')).toBe(changed);
    // Two new lines on top: the hunks still find their context.
    const moved = `// header\n// more\n${before}`;
    expect(applyDiff(new Map([['src/a.ts', moved]]), diff).get('src/a.ts')).toBe(`// header\n// more\n${changed}`);
  });

  it('refuses code that changed under the patch, and handles new and deleted files', () => {
    const diff = unifiedDiff('src/a.ts', before, changed);
    expect(() => applyDiff(new Map([['src/a.ts', before.replace('return 2;', 'return 22;')]]), diff)).toThrow(PatchError);
    expect(() => applyDiff(new Map(), diff)).toThrow(/not in the repository/);

    const added = unifiedDiff('db/migrations/0003_idx.sql', null, 'CREATE INDEX x;\n');
    expect(added).toContain('new file mode 100644\n--- /dev/null\n+++ b/db/migrations/0003_idx.sql');
    expect(parseUnifiedDiff(added)[0]).toMatchObject({ oldPath: null, newPath: 'db/migrations/0003_idx.sql' });
    expect(applyDiff(new Map(), added).get('db/migrations/0003_idx.sql')).toBe('CREATE INDEX x;\n');
    expect(() => applyDiff(new Map([['db/migrations/0003_idx.sql', 'other']]), added)).toThrow(/already exists/);

    const removed = unifiedDiff('old.txt', 'bye\n', null);
    expect(applyDiff(new Map([['old.txt', 'bye\n']]), removed).get('old.txt')).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------ paths

describe('repository paths', () => {
  const index = repoIndex(['services/checkout/src/cart.ts', 'services/billing/src/cart.ts', 'src/lib/util.ts', 'app/models/order.py']);

  it('maps runtime paths through rules, container prefixes and unique suffixes', () => {
    expect(mapToRepo('src/lib/util.ts', index)).toEqual({ path: 'src/lib/util.ts', mappedBy: 'exact' });
    expect(mapToRepo('/usr/src/app/src/lib/util.ts:12:4', index)).toEqual({ path: 'src/lib/util.ts', mappedBy: 'prefix' });
    expect(mapToRepo('webpack:///./src/lib/util.ts', index)?.path).toBe('src/lib/util.ts');
    expect(mapToRepo('/srv/checkout/src/cart.ts', index)).toEqual({ path: 'services/checkout/src/cart.ts', mappedBy: 'suffix' });
    expect(mapToRepo('/var/task/models/order.py', index)?.path).toBe('app/models/order.py');
    // Two files end with src/cart.ts: no guess.
    expect(mapToRepo('/x/src/cart.ts', index)).toBeNull();
    expect(mapToRepo('/x/src/cart.ts', index, [{ from: '/x/', to: 'services/billing/' }])).toEqual({ path: 'services/billing/src/cart.ts', mappedBy: 'rule' });
  });

  it('keeps paths inside the repository and applies denied globs', () => {
    expect(safeRepoPath('./src/a.ts')).toBe('src/a.ts');
    for (const bad of ['../etc/passwd', 'src/../../x', '/etc/passwd', 'C:/x', '.git/config', 'a/.git/hooks/pre-commit']) expect(safeRepoPath(bad)).toBeNull();
    const denied = defaultAutofixPolicy().deniedPaths;
    expect(deniedBy('.github/workflows/ci.yml', denied)).toBe('.github/workflows/**');
    expect(deniedBy('web/package-lock.json', denied)).toBe('**/package-lock.json');
    expect(deniedBy('config/.env', denied)).toBe('**/.env');
    expect(deniedBy('src/checkout/cart.ts', denied)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------ fixers

describe('null guard', () => {
  it('reads V8, Firefox and Safari messages', () => {
    expect(parseNullAccess("Cannot read properties of undefined (reading 'total')")).toEqual({ prop: 'total', object: null });
    expect(parseNullAccess('can\'t access property "total", order is undefined')).toEqual({ prop: 'total', object: 'order' });
    expect(parseNullAccess("undefined is not an object (evaluating 'order.total')")).toEqual({ prop: 'total', object: 'order' });
    expect(parseNullAccess('connect ECONNREFUSED 127.0.0.1:5432')).toBeNull();
  });

  it('makes the failing read optional, never an assignment target', () => {
    expect(guardJsLine('  const name = user.profile.name;', { prop: 'name', object: null }, null)?.text).toBe('  const name = user.profile?.name;');
    expect(guardJsLine('  if (cart.items.length > 0) {', { prop: 'length', object: null }, null)?.text).toBe('  if ((cart.items?.length ?? 0) > 0) {');
    expect(guardJsLine("  const v = row['total'];", { prop: 'total', object: null }, null)?.text).toBe("  const v = row?.['total'];");
    expect(guardJsLine('  order.total = 0;', { prop: 'total', object: null }, null)).toBeNull();
    expect(guardJsLine("  const s = 'order.total';", { prop: 'total', object: null }, null)).toBeNull();
  });

  it('patches the frame in the repository, and returns early in Python', async () => {
    const src = ['export function shippingFor(order) {', '  const country = order.address.country;', "  return country === 'US' ? 5 : 15;", '}', ''].join('\n');
    const e = evidence({ error: error('TypeError', "Cannot read properties of undefined (reading 'country')"), frames: [frame('src/shipping.js', 2, 34, 'shippingFor')] });
    const fix = await runFixers(fixInput(e, { 'src/shipping.js': src }));
    expect(fix).toMatchObject({ fixer: 'null_guard', confidence: 'high', at: { path: 'src/shipping.js', line: 2 } });
    expect(after(fix?.changes, 'src/shipping.js')).toBe(src.replace('order.address.country', 'order.address?.country'));

    const py = ['def order_total(order):', '    customer = order.customer', '    return customer.discount * order.amount', ''].join('\n');
    expect(guardPython(py, 3, 'discount')?.text).toBe(
      ['def order_total(order):', '    customer = order.customer', '    if customer is None:', '        return None', '    return customer.discount * order.amount', ''].join('\n'),
    );
    const pe = evidence({ error: error('AttributeError', "'NoneType' object has no attribute 'discount'"), frames: [frame('app/orders.py', 3)] });
    expect((await runFixers(fixInput(pe, { 'app/orders.py': py })))?.fixer).toBe('null_guard');
  });
});

describe('other offline fixers', () => {
  it('adds a missing await', async () => {
    const src = ['async function loadCart(id) {', '  return db.carts.find(id);', '}', '', 'export async function checkout(req) {', '  const cart = loadCart(req.userId);', '  return cart.items.length;', '}', ''].join(
      '\n',
    );
    const e = evidence({ error: error('TypeError', "Cannot read properties of undefined (reading 'length')"), frames: [frame('src/checkout.js', 7, 22, 'checkout')] });
    const fix = await runFixers(fixInput(e, { 'src/checkout.js': src }));
    expect(fix).toMatchObject({ fixer: 'missing_await', at: { line: 6 } });
    expect(after(fix?.changes, 'src/checkout.js')).toBe(src.replace('const cart = loadCart', 'const cart = await loadCart'));
  });

  it('stops a loop one step earlier', async () => {
    const src = ['export function names(users) {', '  const out = [];', '  for (let i = 0; i <= users.length; i++) {', '    out.push(users[i].name);', '  }', '  return out;', '}', ''].join('\n');
    const e = evidence({ error: error('TypeError', "Cannot read properties of undefined (reading 'name')"), frames: [frame('src/users.js', 4, 24, 'names')] });
    const fix = await runFixers(fixInput(e, { 'src/users.js': src }));
    expect(fix?.fixer).toBe('off_by_one');
    expect(after(fix?.changes, 'src/users.js')).toBe(src.replace('i <= users.length', 'i < users.length'));
  });

  it('runs N+1 queries concurrently', async () => {
    const src = [
      'export async function withCustomers(db, orders) {',
      '  const out = [];',
      '  for (const order of orders) {',
      '    out.push(await db.customers.find(order.customerId));',
      '  }',
      '  return out;',
      '}',
      '',
    ].join('\n');
    const e = evidence({ problem: 'slow_query', frames: [frame('src/orders.js', 4)] });
    const fix = await runFixers(fixInput(e, { 'src/orders.js': src }));
    expect(fix?.fixer).toBe('n_plus_one');
    expect(after(fix?.changes, 'src/orders.js')).toBe(
      ['export async function withCustomers(db, orders) {', '  const out = await Promise.all(orders.map((order) => db.customers.find(order.customerId)));', '  return out;', '}', ''].join('\n'),
    );
  });

  it('writes an index migration in the repository convention', async () => {
    const files = { 'db/migrations/0001_init.sql': 'CREATE TABLE orders ();\n', 'db/migrations/0002_users.sql': 'CREATE TABLE users ();\n', 'src/app.ts': '' };
    expect(detectMigrations(Object.keys(files))).toMatchObject({ kind: 'sql', dir: 'db/migrations' });
    expect(detectMigrations(['drizzle/migrations/0001_x.sql', 'drizzle/migrations/meta/_journal.json'])).toBeNull();
    const e = evidence({
      problem: 'missing_index',
      title: 'Missing index on orders (customer_id)',
      query: {
        database: 'shop',
        schema: 'public',
        table: 'orders',
        columns: ['customer_id'],
        index: null,
        statement: 'CREATE INDEX CONCURRENTLY orders_customer_id_idx ON public.orders (customer_id);',
        meanMs: 840,
        calls: 1200,
        rowsPerScan: 250000,
      },
    });
    const fix = await runFixers(fixInput(e, files));
    expect(fix?.fixer).toBe('index_migration');
    expect(fix?.changes).toHaveLength(1);
    expect(fix?.changes[0]).toMatchObject({ path: 'db/migrations/0003_add_index_orders_customer_id.sql', before: null });
    expect(fix?.changes[0]?.after).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_customer_id_idx ON public.orders (customer_id);');
  });

  it('upgrades a vulnerable dependency and retries a flaky test', async () => {
    const pkg = '{\n  "dependencies": {\n    "lodash": "^4.17.15",\n    "react": "^18.2.0"\n  }\n}\n';
    const e = evidence({
      problem: 'vulnerable_dependency',
      finding: { rule: 'GHSA-35jh-r3h4-6jhm', severity: 'high', message: 'Command injection', file: 'package.json', line: null, package: 'lodash', version: '4.17.15', fixedVersion: '4.17.21', ecosystem: 'npm', cve: 'CVE-2021-23337' },
    });
    const fix = await runFixers(fixInput(e, { 'package.json': pkg }));
    expect(fix?.fixer).toBe('dependency_bump');
    expect(after(fix?.changes, 'package.json')).toBe(pkg.replace('^4.17.15', '^4.17.21'));

    const spec = "import { expect, it } from 'vitest';\n\nit('applies the coupon', async () => {\n  expect(1).toBe(1);\n});\n";
    const t = evidence({
      problem: 'flaky_test',
      test: { suite: 'checkout', name: 'checkout > applies the coupon', file: 'test/coupon.test.ts', failures: 3, flakes: 3, flakeRate: 0.2, lastError: 'Timeout', quarantined: false, testId: null },
    });
    const flaky = await runFixers(fixInput(t, { 'test/coupon.test.ts': spec }));
    expect(flaky?.fixer).toBe('flaky_retry');
    expect(after(flaky?.changes, 'test/coupon.test.ts')).toContain("it('applies the coupon', { retry: 2 }, async () => {");
    expect(addRetry("def test_pay():\n    assert pay()\n", 'pytest', 'tests/test_pay.py::test_pay')?.text).toBe('import pytest\n@pytest.mark.flaky(reruns=2)\ndef test_pay():\n    assert pay()\n');
  });

  it("rightsizes the workload's own manifest, or adds a patch file when there is none", async () => {
    const GIB = 2 ** 30;
    const usage = { samples: 1344, coverage: 1, avg: 1.2, p50: 1.2, p90: 1.25, p95: 1.3, p99: 1.4, max: 1.6 };
    const workload = {
      id: 'r1',
      key: 'shop-prod/shop/Deployment/checkout',
      runId: null,
      cluster: 'shop-prod',
      namespace: 'shop',
      kind: 'Deployment',
      name: 'checkout',
      labels: {},
      service: 'checkout',
      pool: 'general',
      action: 'downsize',
      status: 'open',
      mode: 'balanced',
      policyId: null,
      policyName: null,
      containers: [
        {
          name: 'app',
          image: 'ghcr.io/acme/checkout:1.42.0',
          current: { requests: { cpu: 6, memory: 8 * GIB }, limits: { cpu: 8, memory: 8 * GIB } },
          recommended: { requests: { cpu: 1.5, memory: 2 * GIB }, limits: { cpu: null, memory: 3 * GIB } },
          usage: { cpu: usage, memory: { ...usage, avg: 1.5 * GIB, p50: 1.5 * GIB, p90: 1.6 * GIB, p95: 1.6 * GIB, p99: 1.7 * GIB, max: 2.4 * GIB } },
          throttling: null,
          ooms: 0,
          restarts: 0,
          startupExcluded: 0,
          guardrails: [],
        },
      ],
      scaling: null,
      replicas: { current: 16, recommended: 16 },
      idle: null,
      cost: { current: 2300, recommended: 700, savings: 1600 },
      risk: 'low',
      riskReasons: [],
      confidence: 0.95,
      summary: 'Lower CPU from 6 cores to 1.5 cores: saves $1,600/mo.',
      dataDays: 14,
      windowDays: 14,
      efficiency: 0.2,
      sparkline: [],
      computedAt: NOW.toISOString(),
      appliedAt: null,
      dismissedAt: null,
      dismissReason: null,
    } as unknown as WorkloadRecommendation;
    const manifest = readFileSync(join(__dirname, 'fixtures', 'rightsizing', 'checkout.yaml'), 'utf8');
    const cart = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: cart\n  namespace: shop\n';
    const e = evidence({ problem: 'rightsizing', title: 'Right-size shop/checkout' });

    const files = { 'k8s/checkout.yaml': manifest, 'k8s/cart.yaml': cart, '.github/workflows/checkout.yml': 'on: push\n', 'README.md': '# shop\n' };
    const fix = await runFixers({ ...fixInput(e, files), workload });
    expect(fix).toMatchObject({ fixer: 'k8s_resources', confidence: 'high', at: { path: 'k8s/checkout.yaml' } });
    expect(fix!.changes).toHaveLength(1);
    expect(fix!.changes[0]!.before).toBe(manifest);
    const out = after(fix!.changes, 'k8s/checkout.yaml')!;
    expect(out).toContain('cpu: "1500m" # six cores');
    expect(out).toContain('memory: 3Gi');
    expect(out).not.toContain('cpu: "8"');
    expect(out).toContain('replicas: 16');

    const fallback = await runFixers({ ...fixInput(e, { 'k8s/cart.yaml': cart }), workload });
    expect(fallback).toMatchObject({ fixer: 'k8s_resources', confidence: 'low' });
    expect(fallback!.changes).toMatchObject([{ path: 'rightsizing/shop-prod/shop/deployment-checkout.patch.yaml', before: null }]);
  });

  it('gives up when nothing matches', async () => {
    const e = evidence({ error: error('Error', 'Payment declined'), frames: [frame('src/pay.js', 1)] });
    expect(await runFixers(fixInput(e, { 'src/pay.js': 'export const pay = () => { throw new Error("Payment declined"); };\n' }))).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------ validation

describe('patch validation', () => {
  const policy = { deniedPaths: defaultAutofixPolicy().deniedPaths, maxFiles: 5, maxLines: 200 };
  const patchOf = (changes: FixChange[]) => buildPatch({ fixer: 'null_guard', summary: 'Fix', changes, tests: null, notes: [] }, 'deterministic');
  const status = (v: { checks: Array<{ id: string; status: string }> }) => Object.fromEntries(v.checks.map((c) => [c.id, c.status]));

  it('passes a small, parseable change where the evidence points', async () => {
    const before = 'export const total = (o) => o.items.length;\n';
    const v = await validatePatch(patchOf([{ path: 'src/total.ts', before, after: before.replace('o.items', 'o?.items') }]), { policy, scopePaths: ['src/total.ts'], now: NOW });
    expect(v.ok).toBe(true);
    expect(status(v)).toEqual({ applies: 'pass', syntax: 'pass', denied_paths: 'pass', size: 'pass', secrets: 'pass', scope: 'pass' });
  });

  it('fails broken syntax, denied paths, size and secrets, and warns outside the evidence', async () => {
    const before = 'export function f() {\n  return 1;\n}\n';
    const broken = await validatePatch(patchOf([{ path: 'src/f.ts', before, after: before.replace('return 1;', 'return (1;') }]), { policy, scopePaths: ['src/f.ts'] });
    expect(broken.ok).toBe(false);
    expect(status(broken).syntax).toBe('fail');

    const workflow = await validatePatch(patchOf([{ path: '.github/workflows/ci.yml', before: 'on: push\n', after: 'on: [push]\n' }]), { policy, scopePaths: [] });
    expect(status(workflow)).toMatchObject({ denied_paths: 'fail', scope: 'skip' });

    const big = await validatePatch(patchOf([{ path: 'src/f.ts', before, after: `${before}// a\n// b\n` }]), { policy: { ...policy, maxLines: 1 }, scopePaths: ['src/f.ts'] });
    expect(status(big).size).toBe('fail');

    const leak = 'const apiKey = "sk-live-4f9a8b7c6d5e4f3a2b1c";\n';
    expect(secretLines(unifiedDiff('src/k.ts', '', leak))).toHaveLength(1);
    const secret = await validatePatch(patchOf([{ path: 'src/f.ts', before, after: `${before}${leak}` }]), { policy, scopePaths: ['src/f.ts'] });
    expect(status(secret).secrets).toBe('fail');

    const elsewhere = await validatePatch(patchOf([{ path: 'lib/other.ts', before, after: before.replace('1', '2') }]), { policy, scopePaths: ['src/f.ts'] });
    expect(elsewhere.ok).toBe(true);
    expect(status(elsewhere).scope).toBe('warn');
  });
});

// ------------------------------------------------------------------------------------------ model edits

describe('model edits', () => {
  const files = new Map([['src/a.ts', 'const a = 1;\nconst b = a.x;\n']]);

  it('applies exact, unique find-and-replace edits to the files it was given', () => {
    const res = applyEdits([{ path: 'src/a.ts', find: 'a.x', replace: 'a?.x' }], files);
    expect(res).toEqual({ changes: [{ path: 'src/a.ts', before: files.get('src/a.ts'), after: 'const a = 1;\nconst b = a?.x;\n' }], at: { path: 'src/a.ts', line: 2 } });
  });

  it('rejects edits that do not apply cleanly', () => {
    expect(applyEdits([], files)).toEqual({ error: 'The model proposed no edit' });
    expect(applyEdits([{ path: 'src/other.ts', find: 'a', replace: 'b' }], files)).toMatchObject({ error: expect.stringContaining('was not given to the model') });
    expect(applyEdits([{ path: '../src/a.ts', find: 'a', replace: 'b' }], files)).toMatchObject({ error: expect.stringContaining('was not given') });
    expect(applyEdits([{ path: 'src/a.ts', find: 'const', replace: 'let' }], files)).toMatchObject({ error: expect.stringContaining('more than once') });
    expect(applyEdits([{ path: 'src/a.ts', find: 'zzz', replace: 'y' }], files)).toMatchObject({ error: expect.stringContaining('not in src/a.ts') });
    expect(applyEdits([{ path: 'src/a.ts', find: 'a.x', replace: 'a.x' }], files)).toEqual({ error: 'The edits change nothing' });
  });
});

// ------------------------------------------------------------------------------------------ sources

describe('evidence from a payload', () => {
  it('parses the stack and infers the problem', () => {
    const stack = "TypeError: Cannot read properties of undefined (reading 'country')\n    at shippingFor (/usr/src/app/src/shipping.js:2:34)\n    at node:internal/process/task_queues:95:5";
    const frames = framesOf(stack);
    expect(frames[0]).toEqual({ fn: 'shippingFor', file: '/usr/src/app/src/shipping.js', line: 2, column: 34, inApp: true });
    const load = applyPayload(
      null,
      {
        stack,
        service: 'checkout',
        logs: ['payment step failed', '2026-03-02T10:15:04.120Z ERROR quote 500', '[2026-03-02 10:15:05,250+01:00] [warn]: retrying', '2026-13-45T99:00:00Z nope'],
      },
      'manual',
    );
    expect(load).toMatchObject({
      problem: 'exception',
      title: "TypeError: Cannot read properties of undefined (reading 'country')",
      service: 'checkout',
      error: { type: 'TypeError', message: "Cannot read properties of undefined (reading 'country')" },
    });
    expect(load.logs).toEqual([
      { at: '', level: null, message: 'payment step failed' },
      { at: '2026-03-02T10:15:04.120Z', level: 'error', message: 'quote 500' },
      { at: '2026-03-02T09:15:05.250Z', level: 'warn', message: 'retrying' },
      { at: '', level: null, message: '2026-13-45T99:00:00Z nope' },
    ]);
    expect(applyPayload(null, { test: { name: 'pays', flaky: true } }, 'ci_test').problem).toBe('flaky_test');
    expect(applyPayload(null, { finding: { rule: 'CVE', package: 'lodash' } }, 'codesec').problem).toBe('vulnerable_dependency');
    expect(applyPayload(null, { file: 'src/a.ts', line: 3, title: 'Look here' }, 'manual').frames).toEqual([{ fn: null, file: 'src/a.ts', line: 3, column: null, inApp: true }]);
  });

  it('reads repositories from URLs and owner/name', () => {
    expect(repoTarget('Acme/Shop')).toEqual({ repo: 'acme/shop', host: null, webUrl: null });
    expect(repoTarget('https://github.com/acme/shop.git')).toMatchObject({ repo: 'acme/shop', host: 'github.com' });
    expect(repoTarget('git@gitlab.example.com:group/sub/app.git')).toMatchObject({ repo: 'group/sub/app', host: 'gitlab.example.com' });
    expect(repoTarget('')).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------ CI, policy and sessions

describe('CI, reverts, policy and session rules', () => {
  it('merges check states and spots reverts', () => {
    const c = (state: 'pending' | 'running' | 'passed' | 'failed') => ({ name: state, state, url: null, source: 'scm' as const });
    expect(overallCi([])).toBe('none');
    expect(overallCi([c('passed'), c('running')])).toBe('running');
    expect(overallCi([c('passed'), c('pending')])).toBe('pending');
    expect(overallCi([c('running'), c('failed')])).toBe('failed');
    expect(overallCi([c('passed'), c('passed')])).toBe('passed');

    const mergeSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    expect(isRevertOf('Revert "fix"\n\nThis reverts commit a1b2c3d4e5f6.', { mergeSha, title: 'x' })).toBe(true);
    expect(isRevertOf('Revert "Guard order.address against undefined" (#12)', { mergeSha: null, title: 'Draft: Guard order.address against undefined' })).toBe(true);
    expect(isRevertOf('This reverts commit ffffffffffff.', { mergeSha, title: 'x' })).toBe(false);
    expect(isRevertOf('Fix the cart', { mergeSha, title: 'Fix the cart' })).toBe(false);
  });

  it('keeps valid policy fields and drops bad ones', () => {
    const p = normalizePolicy({ requireApproval: false, maxFiles: 9000, branchPrefix: '../evil', labels: ['autofix'], sources: ['manual', 'nope'] });
    expect(p).toMatchObject({ requireApproval: false, maxFiles: 5, branchPrefix: 'opsvorn/autofix-', labels: ['autofix'], openRole: 'responder' });
    expect(p.sources).toEqual(defaultAutofixPolicy().sources);
    expect(normalizePolicy(null)).toEqual(defaultAutofixPolicy());
  });

  it('says why a patch cannot become a pull request and what can be retried', () => {
    const policy = defaultAutofixPolicy();
    const conn = { connection: { id: 'c', name: 'GitHub', enabled: true }, client: {} } as unknown as Parameters<typeof blockedReason>[2];
    expect(blockedReason(policy, { repo: 'acme/shop' }, conn)).toBeNull();
    expect(blockedReason({ ...policy, suggestOnly: true }, { repo: 'acme/shop' }, conn)).toMatch(/suggest only/);
    expect(blockedReason(policy, { repo: null }, conn)).toMatch(/No repository/);
    expect(blockedReason({ ...policy, repos: ['acme/api-*'] }, { repo: 'acme/shop' }, conn)).toMatch(/not one of the repositories/);
    expect(blockedReason(policy, { repo: 'acme/shop' }, null)).toMatch(/No source control connection/);
    expect(blockedReason(policy, { repo: 'acme/shop' }, { ...conn!, client: null })).toMatch(/has no token/);

    const ok = { ok: true, checks: [], at: '' };
    const patch = {} as never;
    expect(retrySteps({ status: 'failed', evidence: null, patch: null, validation: null })).toEqual(['evidence']);
    expect(retrySteps({ status: 'suggested', evidence: {} as never, patch, validation: ok })).toEqual(['evidence', 'root_cause', 'validate', 'pull_request']);
    expect(retrySteps({ status: 'awaiting_approval', evidence: {} as never, patch, validation: ok })).toEqual(['evidence', 'root_cause', 'validate']);
    expect(retrySteps({ status: 'pr_open', evidence: {} as never, patch, validation: ok })).toEqual(['ci']);
    expect(retrySteps({ status: 'merged', evidence: {} as never, patch, validation: ok })).toEqual([]);
    expect(median([])).toBeNull();
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(3);
  });

  it('redacts the pull request text but keeps the links Opsvorn builds', () => {
    const row = {
      id: 'af-1234567890',
      source: 'apm_error',
      provider: null,
      evidence: evidence({
        title: 'Card charge failed for ada@example.com',
        ref: 'main',
        refKind: 'default_branch',
        sourceUrl: '/apm/errors/e1',
        items: [
          { id: 'E1', kind: 'log', title: 'Log from 10.1.2.3', detail: '\ncharging with sk-live-4f9a8b7c6d5e4f3a2b1c failed', url: null },
          { id: 'E2', kind: 'code', title: 'Code around src/pay.js:4', detail: '3 | const a = 1;\n4 | pay(a);', url: 'https://github.test/acme/shop/blob/main/src/pay.js#L4' },
        ],
      }),
      rootCause: { markdown: '### Why\nThe token=hunter2-secret was logged [E1].' },
      patch: { via: 'deterministic', fixer: 'null_guard', summary: 'guard the card', files: [{ path: 'src/pay.js', additions: 1, deletions: 1 }], notes: [], tests: null },
      validation: { ok: true, at: '', checks: [{ label: 'Syntax', status: 'pass', detail: null }] },
    } as unknown as Parameters<typeof prBody>[1];
    const body = prBody({ config: { baseUrl: 'http://10.0.0.5:4081' } } as never, row, 'Grace');
    expect(body).toContain('**Card charge failed for [email]** ([APM error](http://10.0.0.5:4081/apm/errors/e1))');
    expect(body).toContain('[Opsvorn autofix](http://10.0.0.5:4081/autofix/sessions/af-1234567890) after Grace approved');
    expect(body).toContain('#### Why\nThe token=[redacted] was logged [E1].');
    expect(body).toContain('**[E1]** Log from [ip] — charging with [secret] failed');
    expect(body).toContain('[Code around src/pay.js:4](https://github.test/acme/shop/blob/main/src/pay.js#L4)\n');
    expect(body).not.toMatch(/sk-live|hunter2|ada@example/);
  });
});

describe('a repository host with a hiccup', () => {
  const answer = (replies: Array<Response | Error>) => {
    const calls: string[] = [];
    setAutofixFetch(async (_url, init) => {
      calls.push(init?.method ?? 'GET');
      const r = replies.shift()!;
      if (r instanceof Error) throw r;
      return r;
    });
    return calls;
  };
  const client = scmClient({ provider: 'github', apiUrl: 'https://api.github.com', token: 'ghp_test' });
  const repo = () => Response.json({ full_name: 'acme/shop', default_branch: 'main', html_url: 'https://github.com/acme/shop', private: true, permissions: { push: true } });

  afterEach(() => setAutofixFetch(null));

  it('repeats a read that failed or found the host unavailable', async () => {
    let calls = answer([new TypeError('fetch failed'), repo()]);
    expect(await client.repoInfo('acme/shop')).toMatchObject({ defaultBranch: 'main' });
    expect(calls).toEqual(['GET', 'GET']);
    calls = answer([new Response('', { status: 503 }), repo()]);
    expect(await client.repoInfo('acme/shop')).toMatchObject({ defaultBranch: 'main' });
    expect(calls).toEqual(['GET', 'GET']);
  });

  it('sends a write once, since it may have gone through', async () => {
    const calls = answer([new TypeError('fetch failed')]);
    await expect(client.createBranch('acme/shop', 'opsvorn/fix', 'a'.repeat(40))).rejects.toThrow();
    expect(calls).toEqual(['POST']);
  });
});
