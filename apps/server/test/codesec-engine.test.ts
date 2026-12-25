import { afterEach, describe, expect, it } from 'vitest';
import { analyzeFiles, type AnalyzeOptions } from '../src/security/code/analyze';
import { prepareFile } from '../src/security/code/engine';
import { fromFileMap } from '../src/security/code/files';
import { matchRoute, normalizeRoutePath, parseResource, routeContaining, extractRoutes } from '../src/security/code/routes';
import { builtinRules, parseCustomRules } from '../src/security/code/rules';
import { setTypeScriptOverride } from '../src/security/code/ts-engine';
import { JS_CASES, PACK_CASES, type RuleCase } from './codesec-fixtures';

const pathOf = (c: RuleCase) => (c.rule.startsWith('js.') ? `src/${c.file}` : c.file);

function analyze(files: Record<string, string>, opts: Partial<AnalyzeOptions> = {}) {
  return analyzeFiles(fromFileMap(files), { hashKey: 'engine-test-key', secrets: false, ...opts });
}

const ids = (r: Awaited<ReturnType<typeof analyze>>) => r.findings.map((f) => f.ruleId);

afterEach(() => setTypeScriptOverride(undefined));

describe('rule packs', () => {
  it('has a vulnerable sample for every JavaScript rule', () => {
    const covered = new Set(JS_CASES.map((c) => c.rule));
    const jsRules = builtinRules().filter((r) => r.id.startsWith('js.'));
    expect(jsRules.length).toBeGreaterThan(40);
    expect(jsRules.map((r) => r.id).filter((id) => !covered.has(id))).toEqual([]);
    const all = new Set(builtinRules().map((r) => r.id));
    for (const c of [...JS_CASES, ...PACK_CASES]) expect(all.has(c.rule), c.rule).toBe(true);
    for (const lang of ['py.', 'go.', 'java.', 'rb.']) expect(builtinRules().filter((r) => r.id.startsWith(lang)).length).toBeGreaterThanOrEqual(15);
  });

  for (const engine of ['typescript', 'fallback'] as const) {
    describe(`JavaScript (${engine} engine)`, () => {
      const opts = engine === 'fallback' ? { ts: null } : {};
      it.each(JS_CASES.map((c) => [c.rule, c] as const))('%s', async (_id, c) => {
        const path = pathOf(c);
        const r = await analyze({ [path]: c.vuln }, opts);
        const hit = r.findings.find((f) => f.ruleId === c.rule);
        expect(hit, `${c.rule} should fire, got ${ids(r).join(', ')}`).toBeDefined();
        expect(hit!.path).toBe(path);
        expect(hit!.kind).toBe('sast');
        expect(hit!.line).toBeGreaterThan(0);
        expect(hit!.excerpt?.lines.length).toBeGreaterThan(0);
        expect(r.stats.engine).toBe(engine);
        const def = builtinRules().find((d) => d.id === c.rule)!;
        if (def.kind === 'taint') {
          expect(hit!.meta.engine).toBe(engine);
          expect(hit!.reducedFidelity).toBe(engine === 'fallback');
          expect(hit!.flow[0]?.kind).toBe('source');
          expect(hit!.flow.at(-1)?.kind).toBe('sink');
        }
        if (c.autofix) {
          expect(hit!.autofix).toContain(`--- a/${path}`);
          expect(hit!.autofix).toContain(`+++ b/${path}`);
          expect(hit!.autofix).toMatch(new RegExp(`^@@ -${hit!.line},1 \\+${hit!.line},1 @@$`, 'm'));
          expect(hit!.autofix!.split('\n').find((l) => l.startsWith('+') && !l.startsWith('+++'))).toContain(c.autofix);
        }
        for (const safe of c.safe ?? []) {
          const s = await analyze({ [path]: safe }, opts);
          expect(ids(s), `${c.rule} should not fire on:\n${safe}`).not.toContain(c.rule);
        }
      });
    });
  }

  for (const engine of ['typescript', 'fallback'] as const) {
    it.each(PACK_CASES.map((c) => [c.rule, c] as const))(`%s (${engine})`, async (_id, c) => {
      const opts = engine === 'fallback' ? { ts: null } : {};
      const r = await analyze({ [c.file]: c.vuln }, opts);
      const hit = r.findings.find((f) => f.ruleId === c.rule);
      expect(hit, `${c.rule} should fire, got ${ids(r).join(', ')}`).toBeDefined();
      // The compiler only parses JavaScript and TypeScript; other languages always run on the token engine.
      expect(hit!.reducedFidelity).toBe(false);
      if (c.autofix) expect(hit!.autofix!.split('\n').find((l) => l.startsWith('+') && !l.startsWith('+++'))).toContain(c.autofix);
      for (const safe of c.safe ?? []) expect(ids(await analyze({ [c.file]: safe }, opts)), safe).not.toContain(c.rule);
    });
  }
});

describe('taint flows', () => {
  const handler = `app.get('/search', async (req, res) => {\n  const q = req.query.q;\n  const rows = await db.query("SELECT * FROM items WHERE name = '" + q + "'");\n  res.json(rows);\n});\n`;

  it('records the source, the assignment and the sink', async () => {
    const r = await analyze({ 'src/search.ts': handler });
    const f = r.findings.find((x) => x.ruleId === 'js.sql-injection')!;
    expect(f.severity).toBe('critical');
    expect(f.cwe).toContain('CWE-89');
    expect(f.line).toBe(3);
    expect(f.flow[0]).toMatchObject({ kind: 'source', line: 2, label: expect.stringContaining('req.query.q') });
    expect(f.flow.at(-1)).toMatchObject({ kind: 'sink', line: 3, label: expect.stringContaining('db.query') });
    // The pattern rule for the same line is superseded by the taint finding.
    expect(ids(r)).not.toContain('js.sql-string-build');
    expect(r.routes).toEqual([expect.objectContaining({ method: 'GET', path: '/search', file: 'src/search.ts', line: 1, endLine: 5, framework: 'express' })]);
  });

  it('records each assignment between the source and the sink', async () => {
    const src = `app.get('/search', async (req, res) => {\n  const q = req.query.q;\n  const where = "name = '" + q + "'";\n  res.json(await db.query("SELECT * FROM items WHERE " + where));\n});\n`;
    const f = (await analyze({ 'src/search.ts': src })).findings.find((x) => x.ruleId === 'js.sql-injection')!;
    expect(f.flow.map((s) => [s.kind, s.line])).toEqual([
      ['source', 2],
      ['step', 3],
      ['sink', 4],
    ]);
    expect(f.flow[1]!.label).toContain('where');
  });

  it('follows taint through a function defined in the same file', async () => {
    const src = `function buildQuery(name) {\n  return "SELECT * FROM users WHERE name = '" + name + "'";\n}\napp.get('/users', async (req, res) => {\n  const sql = buildQuery(req.query.name);\n  res.json(await db.query(sql));\n});\n`;
    const f = (await analyze({ 'src/users.js': src })).findings.find((x) => x.ruleId === 'js.sql-injection')!;
    expect(f.line).toBe(6);
    expect(f.flow.map((s) => s.kind)).toContain('call');
    expect(f.flow.some((s) => s.line === 2)).toBe(true);
  });

  it('falls back to the token engine without the compiler', async () => {
    setTypeScriptOverride(null);
    const r = await analyze({ 'src/search.ts': handler });
    expect(r.stats).toMatchObject({ engine: 'fallback', reducedFidelity: true });
    const f = r.findings.find((x) => x.ruleId === 'js.sql-injection')!;
    expect(f).toMatchObject({ reducedFidelity: true, meta: expect.objectContaining({ engine: 'fallback' }) });
    expect(f.flow[0]?.kind).toBe('source');
    setTypeScriptOverride(undefined);
    expect((await analyze({ 'src/search.ts': handler })).stats).toMatchObject({ engine: 'typescript', reducedFidelity: false });
  });
});

describe('suppressions and configuration', () => {
  const vuln = (comment: string) => `app.get('/hello', (req, res) => {\n${comment}\n  res.send('<h1>' + req.query.name + '</h1>');\n});\n`;

  it('honors opsvorn-ignore comments for the named rule only', async () => {
    const above = (await analyze({ 'src/a.js': vuln('  // opsvorn-ignore[js.xss]: rendered as text by the proxy') })).findings.find((f) => f.ruleId === 'js.xss')!;
    expect(above.suppressed).toEqual({ reason: 'rendered as text by the proxy' });
    const short = (await analyze({ 'src/a.js': vuln('  // opsvorn-ignore[xss]: short id') })).findings.find((f) => f.ruleId === 'js.xss')!;
    expect(short.suppressed?.reason).toBe('short id');
    const other = (await analyze({ 'src/a.js': vuln('  // opsvorn-ignore[js.sql-injection]: wrong rule') })).findings.find((f) => f.ruleId === 'js.xss')!;
    expect(other.suppressed).toBeNull();
    const foreign = (await analyze({ 'src/a.js': vuln('  // nosemgrep') })).findings.find((f) => f.ruleId === 'js.xss')!;
    expect(foreign.suppressed).not.toBeNull();
    const sameLine = `app.get('/hello', (req, res) => {\n  res.send('<h1>' + req.query.name + '</h1>'); // opsvorn-ignore[js.*]: legacy page\n});\n`;
    expect((await analyze({ 'src/a.js': sameLine })).findings.find((f) => f.ruleId === 'js.xss')!.suppressed?.reason).toBe('legacy page');
  });

  it('applies disabled rules and severity overrides', async () => {
    const src = `const crypto = require('crypto');\nconst d = crypto.createHash('md5').update(x).digest('hex');\n`;
    expect(ids(await analyze({ 'src/a.js': src }, { disabled: new Set(['js.weak-hash']) }))).not.toContain('js.weak-hash');
    const f = (await analyze({ 'src/a.js': src }, { severityOverrides: new Map([['js.weak-hash', 'low']]) })).findings.find((x) => x.ruleId === 'js.weak-hash')!;
    expect(f.severity).toBe('low');
  });

  it('marks findings in tests and skips test-only rules there', async () => {
    const r = await analyze({ 'test/server.test.js': `const crypto = require('crypto');\nconst h = crypto.createHash('md5');\n`, 'src/main.py': 'app.run(debug=True)\n', 'tests/test_app.py': 'app.run(debug=True)\n' });
    expect(r.findings.find((f) => f.ruleId === 'js.weak-hash')?.meta.inTests).toBe(true);
    expect(r.findings.filter((f) => f.ruleId === 'py.debug-enabled').map((f) => f.path)).toEqual(['src/main.py']);
  });

  it('runs custom YAML pattern and taint rules', async () => {
    const yaml = [
      'rules:',
      '  - id: no-legacy-client',
      '    message: Calls the legacy client',
      '    severity: warning',
      '    languages: [javascript]',
      '    pattern: "legacyClient\\\\.call\\\\("',
      '    cwe: CWE-477',
      '  - id: tainted-shell',
      '    message: Request data reaches runShell',
      '    severity: error',
      '    languages: [js]',
      '    taint:',
      '      sources: ["req\\\\.query"]',
      '      sinks: ["runShell\\\\("]',
      '      sanitizers: ["shellSafe\\\\("]',
      '  - id: admin-url',
      '    message: Hard-coded admin URL',
      '    severity: low',
      '    languages: [javascript]',
      '    pattern-regex: "https?://admin\\\\.internal\\\\."',
      '  - id: admin-url-in-code',
      '    message: Only matches outside strings',
      '    severity: low',
      '    languages: [javascript]',
      '    pattern: "admin\\\\.internal"',
    ].join('\n');
    const custom = parseCustomRules(yaml);
    expect(custom.map((r) => [r.id, r.severity, r.kind])).toEqual([
      ['custom.no-legacy-client', 'medium', 'pattern'],
      ['custom.tainted-shell', 'high', 'taint'],
      ['custom.admin-url', 'low', 'pattern'],
      ['custom.admin-url-in-code', 'low', 'pattern'],
    ]);
    const src = `app.get('/x', (req, res) => {\n  legacyClient.call('a');\n  runShell(req.query.cmd);\n  runShell(shellSafe(req.query.cmd));\n  res.json({ admin: 'https://admin.internal.acme.dev/users' });\n});\n`;
    const r = await analyze({ 'src/custom.ts': src }, { rules: [...builtinRules(), ...custom] });
    const found = r.findings.filter((f) => f.ruleId.startsWith('custom.')).map((f) => [f.ruleId, f.line, f.severity]);
    expect(found).toEqual([
      ['custom.no-legacy-client', 2, 'medium'],
      ['custom.tainted-shell', 3, 'high'],
      ['custom.admin-url', 5, 'low'],
    ]);
    expect(r.findings.find((f) => f.ruleId === 'custom.no-legacy-client')!.cwe).toEqual(['CWE-477']);
  });

  it('rejects unsafe or invalid custom rules', () => {
    const rule = (extra: string) => `id: bad\nmessage: m\nseverity: high\nlanguages: [js]\n${extra}`;
    expect(() => parseCustomRules(rule('pattern: "(a+)+$"\n'))).toThrow(/ReDoS/);
    expect(() => parseCustomRules(rule('pattern: "("\n'))).toThrow(/invalid regular expression/);
    expect(() => parseCustomRules(rule(''))).toThrow(/needs pattern, pattern-either or taint/);
    expect(() => parseCustomRules(rule('pattern: a\n').replace('high', 'urgent'))).toThrow(/severity/);
    expect(() => parseCustomRules(rule('pattern: a\n').replace('[js]', '[cobol]'))).toThrow(/no supported languages/);
    expect(() => parseCustomRules(': :\n- [')).toThrow(/invalid YAML/);
    const many = `rules:\n${Array.from({ length: 51 }, (_, i) => `  - id: r${i}\n    message: m\n    severity: low\n    languages: [js]\n    pattern: x${i}\n`).join('')}`;
    expect(() => parseCustomRules(many)).toThrow(/at most 50/);
  });

  it('stops at the time budget or when cancelled', async () => {
    const files = { 'src/a.js': 'const a = 1;\n', 'src/b.js': 'const b = 2;\n', 'src/c.js': 'const c = 3;\n' };
    // A negative budget is already exhausted before the first file.
    const budget = await analyze(files, { budgetMs: -1 });
    expect(budget).toMatchObject({ partial: true, paths: [] });
    expect(budget.stats.skippedReasons.time_budget).toBe(3);
    const ac = new AbortController();
    ac.abort();
    const cancelled = await analyze(files, { signal: ac.signal });
    expect(cancelled).toMatchObject({ partial: true, paths: [] });
    expect(cancelled.stats.skippedReasons.cancelled).toBe(3);
  });

  it('produces stable fingerprints when code moves', async () => {
    const src = `const crypto = require('crypto');\nconst d = crypto.createHash('md5').update(x).digest('hex');\n`;
    const a = (await analyze({ 'src/a.js': src })).findings[0]!;
    const b = (await analyze({ 'src/a.js': `// header\n\n\n${src}` })).findings[0]!;
    expect(a.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(b.line).toBe(a.line + 3);
    expect(b.fingerprint).toBe(a.fingerprint);
    const twice = (await analyze({ 'src/a.js': `${src}const e = crypto.createHash('md5').update(x).digest('hex');\n` })).findings;
    expect(new Set(twice.map((f) => f.fingerprint)).size).toBe(2);
  });
});

describe('routes', () => {
  it('extracts Express, Flask and Go routes and matches APM resources', () => {
    const files = [
      prepareFile('src/server.js', `const app = require('express')();\napp.get('/search', async (req, res) => {\n  res.json([]);\n});\napp.post('/webhooks/test', handler);\nfunction handler(req, res) {\n  res.end();\n}\n`),
      prepareFile('app/views.py', `@app.route("/user/<int:id>", methods=["GET", "POST"])\ndef user(id):\n    return "ok"\n`),
      prepareFile('cmd/main.go', `package main\nfunc main() {\n\thttp.HandleFunc("/charge", func(w http.ResponseWriter, r *http.Request) {\n\t\tw.Write(nil)\n\t})\n}\n`),
    ];
    const routes = extractRoutes(files);
    expect(routes.map((r) => `${r.method} ${r.path} ${r.framework} ${r.file}:${r.line}-${r.endLine}`)).toEqual([
      'GET /search express src/server.js:2-4',
      'POST /webhooks/test express src/server.js:6-8',
      'GET /user/<int:id> flask app/views.py:2-3',
      'POST /user/<int:id> flask app/views.py:2-3',
      'ANY /charge go-http cmd/main.go:3-5',
    ]);
    expect(matchRoute(routes, 'GET /search')?.file).toBe('src/server.js');
    expect(matchRoute(routes, 'POST /api/v2/webhooks/test')?.handler).toBe('handler');
    expect(matchRoute(routes, 'GET /user/42')?.framework).toBe('flask');
    expect(matchRoute(routes, 'POST /charge')?.file).toBe('cmd/main.go');
    expect(matchRoute(routes, 'DELETE /search')).toBeNull();
    expect(routeContaining(routes, 'src/server.js', 7)?.path).toBe('/webhooks/test');
    expect(routeContaining(routes, 'src/server.js', 1)).toBeNull();
    expect(normalizeRoutePath('/users/:id/orders/{orderId}/')).toBe('/users/{}/orders/{}');
    expect(parseResource('payments.v1.PaymentService/Charge')).toEqual({ method: 'RPC', path: 'charge', service: 'paymentservice' });
  });
});
