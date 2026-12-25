import { describe, expect, it } from 'vitest';
import { analyzeFiles } from '../src/security/code/analyze';
import { fromFileMap } from '../src/security/code/files';
import { SARIF_SCHEMA, SarifError, exportSarif, importSarif, validateSarif, type SarifFindingInput } from '../src/security/code/sarif';
import { containsSecret } from '../src/security/code/secrets';
import { secretSamples } from './codesec-fixtures';

const KEY = 'sarif-test-key';
const stripe = secretSamples().find((s) => s.detector === 'stripe-secret-key')!.value;

const loc = (uri: string, startLine: number, extra: Record<string, unknown> = {}, message?: string) => ({
  physicalLocation: { artifactLocation: { uri }, region: { startLine, ...extra } },
  ...(message ? { message: { text: message } } : {}),
});

function codeqlLog(): any {
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'CodeQL',
            version: '2.15.0',
            rules: [
              {
                id: 'js/sql-injection',
                name: 'js/sql-injection',
                shortDescription: { text: 'Database query built from user-controlled sources' },
                help: { text: 'Use parameterized queries.' },
                helpUri: 'https://codeql.github.com/codeql-query-help/javascript/js-sql-injection/',
                properties: { tags: ['security', 'external/cwe/cwe-089'], 'security-severity': '8.8' },
              },
              { id: 'js/weak-cryptographic-algorithm', name: 'js/weak-cryptographic-algorithm', properties: { tags: ['security', 'external/cwe/cwe-327'], 'security-severity': '9.1' } },
            ],
          },
        },
        originalUriBaseIds: { SRCROOT: { uri: 'file:///home/runner/work/checkout/' } },
        artifacts: [{ location: { uri: 'file:///home/runner/work/checkout/src/search.ts' } }],
        results: [
          {
            ruleId: 'js/sql-injection',
            ruleIndex: 0,
            message: { text: 'This query string depends on a [user-provided value](1).' },
            locations: [{ physicalLocation: { artifactLocation: { index: 0 }, region: { startLine: 12, startColumn: 5, endColumn: 30, snippet: { text: 'db.query(sql)' } } } }],
            partialFingerprints: { primaryLocationLineHash: '5c1a2b3c4d5e6f70:1' },
            codeFlows: [
              {
                threadFlows: [
                  {
                    locations: [
                      { location: loc('src/search.ts', 10, {}, 'req.query.q') },
                      { location: loc('src/search.ts', 11, {}, 'sql') },
                      { location: loc('src/search.ts', 12, {}, 'db.query(sql)') },
                    ],
                  },
                ],
              },
            ],
          },
          {
            ruleId: 'js/weak-cryptographic-algorithm',
            ruleIndex: 1,
            level: 'warning',
            message: { text: 'A broken or weak cryptographic algorithm depends on sensitive data.' },
            locations: [loc('file:///home/runner/work/checkout/src/hash.ts', 3)],
            partialFingerprints: { primaryLocationLineHash: '0011223344556677:1' },
          },
          { ruleId: 'js/sql-injection', ruleIndex: 0, baselineState: 'absent', message: { text: 'gone' }, locations: [loc('src/old.ts', 1)] },
          { ruleId: 'js/sql-injection', ruleIndex: 0, kind: 'pass', message: { text: 'checked' }, locations: [loc('src/ok.ts', 1)] },
        ],
      },
    ],
  };
}

describe('SARIF import', () => {
  it('maps CodeQL results with flows, artifacts and source roots', () => {
    const r = importSarif(codeqlLog(), { hashKey: KEY });
    expect(r).toMatchObject({ tools: ['codeql'], results: 4, skipped: 2 });
    expect(r.findings).toHaveLength(2);
    // Findings come back ordered by path and line.
    expect(r.findings.map((f) => f.path)).toEqual(['src/hash.ts', 'src/search.ts']);
    const sqli = r.findings.find((f) => f.ruleId === 'js/sql-injection');
    const hash = r.findings.find((f) => f.ruleId === 'js/weak-cryptographic-algorithm');
    expect(sqli).toMatchObject({
      ruleId: 'js/sql-injection',
      tool: 'codeql',
      kind: 'sast',
      severity: 'high',
      cwe: ['CWE-89'],
      path: 'src/search.ts',
      line: 12,
      col: 5,
      endCol: 30,
      language: 'typescript',
      message: 'This query string depends on a user-provided value.',
      snippet: 'db.query(sql)',
      help: 'Use parameterized queries.',
      helpUri: expect.stringContaining('codeql.github.com'),
      suppressed: null,
    });
    expect(sqli!.flow.map((s) => [s.kind, s.line, s.label])).toEqual([
      ['source', 10, 'req.query.q'],
      ['step', 11, 'sql'],
      ['sink', 12, 'db.query(sql)'],
    ]);
    expect(sqli!.meta.sarif).toMatchObject({ tool: 'codeql', toolVersion: '2.15.0' });
    expect(hash).toMatchObject({ severity: 'critical', path: 'src/hash.ts', cwe: ['CWE-327'] });
    expect(r.rules.map((x) => x.id)).toEqual(['js/sql-injection', 'js/weak-cryptographic-algorithm']);
    for (const f of r.findings) expect(f.fingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(r.findings.map((f) => f.fingerprint)).size).toBe(2);
    // Fingerprints come from the tool's partial fingerprints, so a re-run maps onto the same findings.
    const again = codeqlLog();
    again.runs[0]!.results[0]!.locations = [{ physicalLocation: { artifactLocation: { index: 0 }, region: { startLine: 40, startColumn: 5, endColumn: 30, snippet: { text: 'db.query(sql)' } } } }];
    expect(importSarif(again, { hashKey: KEY }).findings.find((f) => f.ruleId === 'js/sql-injection')!.fingerprint).toBe(sqli!.fingerprint);
  });

  it('maps Semgrep levels, tags and suppressions', () => {
    const log = {
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'Semgrep OSS',
              rules: [
                {
                  id: 'python.lang.security.audit.eval-detected.eval-detected',
                  name: 'python.lang.security.audit.eval-detected.eval-detected',
                  defaultConfiguration: { level: 'warning' },
                  properties: { tags: ['CWE-95: Improper Neutralization of Directives in Dynamically Evaluated Code', 'OWASP-A03:2021 - Injection', 'MEDIUM CONFIDENCE'] },
                },
              ],
            },
          },
          results: [
            {
              ruleId: 'python.lang.security.audit.eval-detected.eval-detected',
              message: { text: 'Detected the use of eval().' },
              locations: [{ physicalLocation: { artifactLocation: { uri: 'app/views.py', uriBaseId: '%SRCROOT%' }, region: { startLine: 4, snippet: { text: '    return eval(request.args["q"])' } } } }],
              fingerprints: { 'matchBasedId/v1': 'f00d' },
              suppressions: [{ kind: 'inSource', justification: 'sandboxed interpreter' }],
            },
            {
              ruleId: 'python.lang.security.audit.eval-detected.eval-detected',
              level: 'error',
              message: { text: 'Detected the use of eval().' },
              locations: [loc('./app/admin.py', 9)],
              suppressions: [{ kind: 'external', status: 'rejected' }],
              properties: { issue_severity: 'LOW' },
            },
          ],
        },
      ],
    };
    const r = importSarif(log, { hashKey: KEY });
    expect(r.tools).toEqual(['semgrep']);
    const a = r.findings.find((f) => f.path === 'app/views.py');
    const b = r.findings.find((f) => f.path === 'app/admin.py');
    expect(a).toMatchObject({ tool: 'semgrep', severity: 'medium', cwe: ['CWE-95'], owasp: 'A03', path: 'app/views.py', language: 'python', suppressed: { reason: 'sandboxed interpreter' } });
    expect(b).toMatchObject({ severity: 'low', path: 'app/admin.py', suppressed: null });
  });

  it('redacts secrets reported by secret scanners', () => {
    const log = {
      version: '2.1.0',
      runs: [
        {
          tool: { driver: { name: 'gitleaks', rules: [{ id: 'stripe-access-token' }, { id: 'generic-api-key' }] } },
          results: [
            {
              ruleId: 'stripe-access-token',
              message: { text: `stripe-access-token has detected secret for file src/pay.js: ${stripe}` },
              locations: [loc('src/pay.js', 2, { snippet: { text: `const stripe = "${stripe}";` } })],
              partialFingerprints: { commitSha: 'abc' },
            },
            { ruleId: 'generic-api-key', message: { text: 'generic-api-key detected' }, locations: [loc('src/cfg.js', 7, { snippet: { text: 'key = Zq8w' } })] },
          ],
        },
      ],
    };
    const r = importSarif(log, { hashKey: KEY });
    const known = r.findings.find((f) => f.path === 'src/pay.js');
    const unknown = r.findings.find((f) => f.path === 'src/cfg.js');
    expect(known).toMatchObject({ kind: 'secret', tool: 'gitleaks', secret: expect.objectContaining({ detector: 'stripe-secret-key' }) });
    expect(known!.snippet).toContain(known!.secret!.preview);
    expect(unknown).toMatchObject({ kind: 'secret', snippet: '[redacted]', excerpt: { startLine: 7, lines: ['[redacted]'] } });
    expect(unknown!.secret!.hash).toMatch(/^[0-9a-f]{32}$/);
    const json = JSON.stringify(r);
    expect(json).not.toContain(stripe);
    expect(json).not.toContain('Zq8w');
    expect(containsSecret(json)).toBe(false);
  });

  it('rejects malformed logs with precise errors', () => {
    expect(validateSarif('nope')).toEqual(['the SARIF log must be a JSON object']);
    expect(validateSarif({ version: '2.1.0' })).toEqual(['runs must be an array']);
    const bad = {
      version: '2.0.0',
      runs: [
        {
          tool: { driver: { rules: [{ id: 'a' }] } },
          results: [{ ruleIndex: 3, level: 'fatal', message: {}, locations: [{ physicalLocation: { region: { startLine: 0 } } }], suppressions: [{ kind: 'maybe' }] }],
        },
      ],
    };
    expect(validateSarif(bad)).toEqual([
      'version must be "2.1.0"',
      'runs[0].tool.driver.name is required',
      'runs[0].results[0].message must have text or id',
      'runs[0].results[0].level is invalid',
      'runs[0].results[0].ruleIndex is out of range',
      'runs[0].results[0].locations[0].physicalLocation.region.startLine must be an integer >= 1',
      'runs[0].results[0].suppressions[0].kind must be inSource or external',
    ]);
    let err: unknown;
    try {
      importSarif(bad, { hashKey: KEY });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SarifError);
    expect((err as SarifError).errors).toHaveLength(7);
  });

  it('caps the number of imported results', () => {
    const log = codeqlLog();
    const r = importSarif(log, { hashKey: KEY, maxResults: 1 });
    expect(r.findings).toHaveLength(1);
    expect(r.skipped).toBe(3);
  });
});

describe('SARIF export', () => {
  it('produces a valid log that imports back onto the same findings', async () => {
    const src = `app.get('/search', async (req, res) => {\n  const q = req.query.q;\n  res.json(await db.query("SELECT * FROM t WHERE n = '" + q + "'"));\n});\nconst stripe = "${stripe}";\nconst crypto = require('crypto');\nconst h = crypto.createHash('md5').update(x).digest('hex');\n`;
    const analyzed = await analyzeFiles(fromFileMap({ 'src/search.js': src }), { hashKey: KEY });
    const byRule = (id: string) => analyzed.findings.find((f) => f.ruleId === id)!;
    const inputs: SarifFindingInput[] = analyzed.findings.map((f) => ({ ...f, state: 'open' as const }));
    const weak = inputs.find((f) => f.ruleId === 'js.weak-hash')!;
    Object.assign(weak, { state: 'ignored', ignoreReason: 'false_positive', ignoreComment: 'checksum only' });
    const doc = exportSarif(inputs, { toolVersion: '0.9.0', repoUrl: 'https://github.com/acme/checkout', commit: 'c'.repeat(40), branch: 'main', automationId: 'opsvorn/acme/checkout' }) as any;

    expect(validateSarif(doc)).toEqual([]);
    expect(doc).toMatchObject({ $schema: SARIF_SCHEMA, version: '2.1.0' });
    expect(doc.runs).toHaveLength(1);
    const run = doc.runs[0];
    expect(run.tool.driver).toMatchObject({ name: 'Opsvorn Code Security', version: '0.9.0' });
    expect(run.versionControlProvenance).toEqual([{ repositoryUri: 'https://github.com/acme/checkout', revisionId: 'c'.repeat(40), branch: 'main' }]);
    expect(run.automationDetails).toEqual({ id: 'opsvorn/acme/checkout' });
    const ruleIds = run.tool.driver.rules.map((r: any) => r.id);
    const sqlRule = run.tool.driver.rules[ruleIds.indexOf('js.sql-injection')];
    expect(sqlRule.properties).toMatchObject({ 'security-severity': '9.5', tags: expect.arrayContaining(['security', 'external/cwe/cwe-089']) });
    expect(sqlRule.defaultConfiguration.level).toBe('error');
    expect(run.tool.driver.rules[ruleIds.indexOf('secret.stripe-secret-key')].properties.tags).toContain('secret');

    const sqlResult = run.results.find((r: any) => r.ruleId === 'js.sql-injection');
    expect(sqlResult).toMatchObject({ level: 'error', ruleIndex: ruleIds.indexOf('js.sql-injection'), partialFingerprints: { 'opsvorn/v1': byRule('js.sql-injection').fingerprint } });
    expect(sqlResult.codeFlows[0].threadFlows[0].locations).toHaveLength(byRule('js.sql-injection').flow.length);
    expect(sqlResult.locations[0].physicalLocation).toMatchObject({ artifactLocation: { uri: 'src/search.js', uriBaseId: '%SRCROOT%' }, region: { startLine: 3 } });
    const weakResult = run.results.find((r: any) => r.ruleId === 'js.weak-hash');
    expect(weakResult.suppressions).toEqual([{ kind: 'external', status: 'accepted', justification: 'false_positive: checksum only' }]);
    const text = JSON.stringify(doc);
    expect(text).not.toContain(stripe);
    expect(containsSecret(text)).toBe(false);

    const back = importSarif(doc, { hashKey: KEY });
    expect(back.tools).toEqual(['opsvorn']);
    expect(back.findings.map((f) => f.fingerprint).sort()).toEqual(analyzed.findings.map((f) => f.fingerprint).sort());
    for (const f of back.findings) expect(f.severity).toBe(byRule(f.ruleId).severity);
    expect(back.findings.find((f) => f.ruleId === 'js.weak-hash')!.suppressed).toEqual({ reason: 'false_positive: checksum only' });
    expect(back.findings.find((f) => f.ruleId === 'secret.stripe-secret-key')!.kind).toBe('secret');
  });

  it('keeps imported tools in their own runs', () => {
    const imported = importSarif(codeqlLog(), { hashKey: KEY }).findings;
    const doc = exportSarif(imported.map((f) => ({ ...f }))) as any;
    expect(validateSarif(doc)).toEqual([]);
    expect(doc.runs.map((r: any) => r.tool.driver.name)).toEqual(['codeql']);
    expect(doc.runs[0].results.map((r: any) => r.properties.severity)).toEqual(imported.map((f) => f.severity));
    expect(exportSarif([]).runs).toHaveLength(1);
  });
});
