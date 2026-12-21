import { describe, expect, it } from 'vitest';
import { analyzeFiles } from '../src/security/code/analyze';
import { fromFileMap } from '../src/security/code/files';
import {
  SECRET_DETECTOR_COUNT,
  containsSecret,
  isPlaceholder,
  listDetectors,
  maskSecret,
  parseGitLog,
  redactSecrets,
  scanSecrets,
  secretHash,
  validTokenChecksum,
  withTokenChecksum,
} from '../src/security/code/secrets';
import { ALNUM, makeRand, secretFalsePositives, secretSamples } from './codesec-fixtures';

const KEY = 'secrets-test-key';
const samples = secretSamples();
const stripe = samples.find((s) => s.detector === 'stripe-secret-key')!;

describe('secret detectors', () => {
  it('has one sample per detector', () => {
    expect(SECRET_DETECTOR_COUNT).toBeGreaterThanOrEqual(60);
    expect(listDetectors()).toHaveLength(SECRET_DETECTOR_COUNT);
    expect(new Set(samples.map((s) => s.detector))).toEqual(new Set(listDetectors().map((d) => d.id)));
  });

  it.each(samples.map((s) => [s.detector, s] as const))('detects %s without exposing it', (_id, s) => {
    const hits = scanSecrets(s.text, { path: s.path, hashKey: KEY });
    expect(hits.map((h) => h.detector)).toEqual([s.detector]);
    const h = hits[0]!;
    expect(h.hash).toBe(secretHash(s.value, KEY));
    expect(h.hash).toMatch(/^[0-9a-f]{32}$/);
    expect(h.preview).not.toContain(s.value);
    expect(h.preview).toContain('…');
    expect(h.length).toBe(s.value.length);
    expect(h.line).toBe(2);
    // Multi-line values (PEM bodies) are hashed and measured without their line breaks.
    expect(s.text.slice(h.start, h.end).replace(/\s+/g, '')).toBe(s.value);
    if (s.severity) expect(h.severity).toBe(s.severity);
    const masked = s.path.includes('.env') ? redactSecrets(s.text, [s.value]) : redactSecrets(s.text);
    expect(masked).not.toContain(s.value);
    if (!s.path.includes('.env')) expect(containsSecret(masked)).toBe(false);
  });

  it.each(secretFalsePositives().map((f) => [f.name, f] as const))('ignores %s', (_name, f) => {
    expect(scanSecrets(f.text, { path: f.path, hashKey: KEY })).toEqual([]);
  });

  it('grades severity by environment', () => {
    const testKey = stripe.text.replace(`sk_${'live'}_`, `sk_${'test'}_`);
    expect(scanSecrets(testKey, { path: 'a.js', hashKey: KEY }).map((h) => [h.detector, h.severity])).toEqual([['stripe-secret-key', 'medium']]);
    const password = makeRand(3)(14);
    const local = scanSecrets(`const db = "postgres://app:${password}@localhost:5432/app";\n`, { path: 'a.js', hashKey: KEY });
    expect(local.map((h) => [h.detector, h.severity])).toEqual([['database-url', 'low']]);
    expect(local[0]!.preview).not.toContain(password);
  });

  it('checks token checksums and placeholders', () => {
    const token = withTokenChecksum('ghp_', makeRand(5)(30, ALNUM));
    expect(validTokenChecksum(token)).toBe(true);
    expect(validTokenChecksum(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`)).toBe(false);
    expect(isPlaceholder('your-api-key-here')).toBe(true);
    expect(isPlaceholder('xxxxxxxxxxxxxxxx')).toBe(true);
    expect(isPlaceholder(makeRand(9)(24, ALNUM))).toBe(false);
    const masked = maskSecret(stripe.value, 8);
    expect(masked).toBe(`${stripe.value.slice(0, 8)}…${stripe.value.slice(-4)}`);
    expect(maskSecret('short', 8)).toBe('…');
  });

  it('honors path, pattern and hash allowlists', () => {
    const scan = (allowlist: { paths?: string[]; patterns?: string[]; hashes?: string[] }, path = stripe.path) =>
      scanSecrets(stripe.text, { path, hashKey: KEY, allowlist: { paths: [], patterns: [], hashes: [], ...allowlist } });
    expect(scan({})).toHaveLength(1);
    expect(scan({ paths: ['fixtures/**'] }, 'fixtures/keys/stripe.js')).toEqual([]);
    expect(scan({ paths: ['fixtures/**'] })).toHaveLength(1);
    expect(scan({ patterns: [`^sk_${'live'}_`] })).toEqual([]);
    expect(scan({ patterns: ['('] })).toHaveLength(1);
    expect(scan({ hashes: [secretHash(stripe.value, KEY)] })).toEqual([]);
    expect(scan({ hashes: [secretHash(stripe.value, 'another-key')] })).toHaveLength(1);
  });
});

describe('secret findings', () => {
  it('never carries the raw value in any field', async () => {
    const files = Object.fromEntries(samples.map((s) => [s.path, s.text]));
    const r = await analyzeFiles(fromFileMap(files), { hashKey: KEY, sast: false });
    const secrets = r.findings.filter((f) => f.kind === 'secret');
    expect(new Set(secrets.map((f) => f.secret!.detector))).toEqual(new Set(samples.map((s) => s.detector)));
    for (const f of secrets) {
      const s = samples.find((x) => x.path === f.path)!;
      const json = JSON.stringify(f);
      expect(json, f.ruleId).not.toContain(s.value);
      expect(f.ruleId).toBe(`secret.${s.detector}`);
      expect(f.secret!.hash).toBe(secretHash(s.value, KEY));
      expect(f.snippet).toContain(f.secret!.preview);
      if (!s.path.includes('.env')) expect(containsSecret(json), f.ruleId).toBe(false);
    }
  });

  it('masks every line of a multi-line key in excerpts', async () => {
    const pem = samples.find((s) => s.detector === 'private-key')!;
    const r = await analyzeFiles(fromFileMap({ [pem.path]: pem.text }), { hashKey: KEY, sast: false });
    const f = r.findings.find((x) => x.ruleId === 'secret.private-key')!;
    expect(f.snippet).toBe(f.secret!.preview);
    const shown = [f.snippet, ...f.excerpt!.lines].join('\n');
    for (const bodyLine of pem.text.split('\n').filter((l) => l.length > 20 && !l.startsWith('-----'))) expect(shown).not.toContain(bodyLine.slice(0, 12));
    expect(f.excerpt!.lines[0]).toContain('BEGIN RSA PRIVATE KEY');
  });

  it('reports secrets that only exist in git history', async () => {
    const sha1 = 'a'.repeat(40);
    const sha2 = 'b'.repeat(40);
    const log = [
      `commit ${sha1}`,
      'Author: Dev <dev@example.com>',
      '',
      '    add payment config',
      '',
      'diff --git a/src/pay.js b/src/pay.js',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/pay.js',
      '@@ -0,0 +1,2 @@',
      '+// payments',
      `+const stripe = "${stripe.value}";`,
      `commit ${sha2}`,
      '',
      '    move key to the environment',
      '',
      'diff --git a/src/pay.js b/src/pay.js',
      '--- a/src/pay.js',
      '+++ b/src/pay.js',
      '@@ -1,2 +1,2 @@',
      ' // payments',
      `-const stripe = "${stripe.value}";`,
      '+const stripe = process.env.STRIPE_KEY;',
    ].join('\n');
    expect(parseGitLog(log)).toEqual([
      { commit: sha1, path: 'src/pay.js', text: `// payments\nconst stripe = "${stripe.value}";`, lines: [1, 2] },
      { commit: sha2, path: 'src/pay.js', text: 'const stripe = process.env.STRIPE_KEY;', lines: [2] },
    ]);
    const r = await analyzeFiles(fromFileMap({ 'src/pay.js': '// payments\nconst stripe = process.env.STRIPE_KEY;\n' }), { hashKey: KEY, history: log });
    const f = r.findings.find((x) => x.kind === 'secret')!;
    expect(f).toMatchObject({ ruleId: 'secret.stripe-secret-key', path: 'src/pay.js', line: 2, severity: 'critical', meta: { history: true } });
    expect(f.title).toContain('git history');
    expect(f.secret!.commits).toEqual([sha1]);
    expect(JSON.stringify(f)).not.toContain(stripe.value);

    // When the secret is still in the tree, the current finding absorbs the commits instead.
    const still = await analyzeFiles(fromFileMap({ 'src/pay.js': `// payments\nconst stripe = "${stripe.value}";\n` }), { hashKey: KEY, history: log });
    const secrets = still.findings.filter((x) => x.kind === 'secret');
    expect(secrets).toHaveLength(1);
    expect(secrets[0]!.meta.history).toBeUndefined();
    expect(secrets[0]!.secret!.commits).toEqual([sha1]);
  });
});
