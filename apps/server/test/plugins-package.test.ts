// Plugin manifests and .vgp packages without a server: validation, signatures, refusing hostile
// archives, and parity with the zero-dependency opsvorn-plugin CLI (packing, validation, scaffolds).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { toFields } from '../src/plugins/jsonschema';
import { addedPermissions, hasCode, hostAllowed, parseManifest, permissionsOf, type Manifest } from '../src/plugins/manifest';
import {
  generateSigningKey,
  PackageError,
  packageFromFiles,
  readDirectory,
  readPackage,
  sha256Hex,
  signingKey,
  signPackage,
  verifySignature,
  writePackage,
} from '../src/plugins/package';
import { PluginSandbox } from '../src/plugins/sandbox/host';
import { writeTar } from '../src/plugins/tar';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = path.join(ROOT, 'tools/create-opsvorn-plugin/opsvorn-plugin.mjs');
const EXAMPLES = path.join(ROOT, 'examples/plugins');
const WORK = fileURLToPath(new URL(`../test-results/plugins-package-${process.pid}-${crypto.randomBytes(3).toString('hex')}/`, import.meta.url));
fs.mkdirSync(WORK, { recursive: true });
afterAll(() => fs.rmSync(WORK, { recursive: true, force: true }));

const exampleDirs = [
  ...fs
    .readdirSync(EXAMPLES, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('_'))
    .map((e) => path.join(EXAMPLES, e.name)),
  path.join(EXAMPLES, '_archive/json-field-check-1.0.0'),
];

function cli(args: string[], env: Record<string, string> = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], { cwd: WORK, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...env }, timeout: 15_000 });
  return { code: res.status, out: res.stdout, err: res.stderr };
}

const manifestOf = (over: Record<string, unknown> = {}) => ({
  id: 'acme.probe',
  name: 'Probe',
  version: '1.0.0',
  contributes: { checks: [{ id: 'probe', name: 'Probe' }] },
  ...over,
});

const filesOf = (manifest: unknown, code = 'module.exports = { checks: { probe: async () => ({ status: "up" }) } };') =>
  new Map<string, Buffer>([
    ['opsvorn-plugin.json', Buffer.from(JSON.stringify(manifest))],
    ['index.js', Buffer.from(code)],
  ]);

/** A gzip'd tar written byte by byte, so tests can produce archives writeTar refuses to make. */
function rawPackage(entries: { path: string; data?: Buffer; type?: string }[]): Buffer {
  const chunks: Buffer[] = [];
  for (const e of entries) {
    const data = e.data ?? Buffer.alloc(0);
    const header = Buffer.alloc(512);
    header.write(e.path, 0, 100, 'utf8');
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write(e.type ?? '0', 156);
    if (e.type === '2') header.write('/etc/passwd', 157);
    header.write('ustar\0', 257);
    header.write('00', 263);
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    chunks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}

const refused = (fn: () => unknown, message: string | RegExp) => {
  expect(fn).toThrow(PackageError);
  expect(fn).toThrow(message);
};

/** Loads a plugin's entry in a real sandbox and returns what it exports. */
async function exportsOf(manifest: Manifest, files: Map<string, Buffer>) {
  const sandbox = new PluginSandbox({
    pluginId: manifest.id,
    version: manifest.version,
    code: files.get(manifest.entry)!.toString('utf8'),
    filename: manifest.entry,
    settings: {},
    onHost: async () => null,
    onLog: () => undefined,
  });
  try {
    return await sandbox.start();
  } finally {
    await sandbox.stop();
  }
}

function expectExportsCover(manifest: Manifest, exported: Awaited<ReturnType<typeof exportsOf>>) {
  const c = manifest.contributes;
  for (const id of c.checks.map((x) => x.id)) expect(exported.checks, `${manifest.id} check ${id}`).toContain(id);
  for (const id of c.notifiers.map((x) => x.id)) expect(exported.notifiers, `${manifest.id} notifier ${id}`).toContain(id);
  for (const id of c.datasources.map((x) => x.id)) expect(exported.datasources, `${manifest.id} data source ${id}`).toContain(id);
  for (const id of c.actions.map((x) => x.id)) expect(exported.actions, `${manifest.id} action ${id}`).toContain(id);
}

describe('manifest', () => {
  it('accepts a minimal manifest and fills in the defaults', () => {
    const res = parseManifest(manifestOf());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.manifest.entry).toBe('index.js');
    expect(res.manifest.opsvorn).toBe('*');
    expect(res.manifest.permissions).toEqual({ network: [], secrets: [], storage: false, metrics: false });
    expect(res.manifest.contributes.checks[0]).toMatchObject({ id: 'probe', timeoutMs: 30_000, config: { type: 'object', properties: {} } });
  });

  it.each([
    ['an id without a publisher', { id: 'probe' }, 'id: Use publisher.name'],
    ['a version that is not semver', { version: '1.0' }, 'version: Must be a semantic version'],
    ['an unknown field', { main: 'index.js' }, 'unknown field "main"'],
    ['no contributions', { contributes: {} }, 'contributes: Declare at least one contribution'],
    ['an entry outside the package', { entry: '../index.js' }, 'entry: Must be a relative path inside the package'],
    ['a URL as a network permission', { permissions: { network: ['https://api.example.com'] } }, 'permissions.network.0: Use a host name'],
    ['a lower-case secret name', { permissions: { secrets: ['token'] } }, 'Secret names are UPPER_SNAKE_CASE'],
    ['duplicate contribution ids', { contributes: { checks: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }] } }, 'Duplicate check id "a"'],
    [
      'a reserved check config field',
      { contributes: { checks: [{ id: 'a', name: 'A', config: { properties: { pluginId: { type: 'string' } } } }] } },
      '"pluginId" is reserved in check configs',
    ],
    [
      'a secret in a check config',
      { contributes: { checks: [{ id: 'a', name: 'A', config: { properties: { token: { type: 'string', format: 'password' } } } }] } },
      'Check configs are stored on the monitor and cannot hold secrets',
    ],
    [
      'a secret in an action input',
      { contributes: { actions: [{ id: 'a', name: 'A', input: { properties: { token: { type: 'string', writeOnly: true } } } }] } },
      'Action inputs are stored in workflows and cannot hold secrets',
    ],
    [
      'a channel type longer than 50 characters',
      { id: 'acme.a-rather-long-plugin-name-xyz', contributes: { notifiers: [{ id: 'notifier-ten', name: 'N' }] } },
      'at most 42 characters',
    ],
    ['a panel outside ui/', { contributes: { panels: [{ id: 'p', title: 'P', path: 'panel.html' }] } }, 'Panels must point to an .html file under ui/'],
  ])('rejects %s', (_name, over, message) => {
    const res = parseManifest(manifestOf(over));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.join('\n')).toContain(message);
  });

  it("keeps the author's field order when the stored manifest comes back from JSONB", () => {
    const authored = ['url', 'method', 'headers', 'field', 'operator', 'expected'];
    const config = { properties: Object.fromEntries(authored.map((k) => [k, { type: 'string' }])) };
    const first = parseManifest(manifestOf({ contributes: { checks: [{ id: 'probe', name: 'Probe', config }] } }));
    if (!first.ok) throw new Error(first.errors.join('\n'));
    // Postgres JSONB returns object keys shortest first, then bytewise.
    const jsonb = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(jsonb)
        : v && typeof v === 'object'
          ? Object.fromEntries(
              Object.entries(v)
                .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1))
                .map(([k, x]) => [k, jsonb(x)]),
            )
          : v;
    const stored = jsonb(JSON.parse(JSON.stringify(first.manifest))) as Record<string, unknown>;
    const again = parseManifest(stored);
    if (!again.ok) throw new Error(again.errors.join('\n'));
    expect(Object.keys(again.manifest.contributes.checks[0]!.config.properties)).not.toEqual(authored);
    expect(toFields(again.manifest.contributes.checks[0]!.config).map((f) => f.key)).toEqual(authored);
  });

  it('matches network permissions by host, wildcard and port', () => {
    expect(hostAllowed(['*.example.com'], 'api.example.com', 443)).toBe(true);
    expect(hostAllowed(['*.example.com'], 'example.com', 443)).toBe(false);
    expect(hostAllowed(['*.example.com'], 'evil-example.com', 443)).toBe(false);
    expect(hostAllowed(['api.example.com:8443'], 'api.example.com', 8443)).toBe(true);
    expect(hostAllowed(['api.example.com:8443'], 'api.example.com', 443)).toBe(false);
    expect(hostAllowed(['api.example.com'], 'API.Example.com.', 1234)).toBe(true);
    expect(hostAllowed(['*'], '10.0.0.1', 80)).toBe(true);
    expect(hostAllowed([], 'api.example.com', 443)).toBe(false);
  });

  it('lists only the permissions an upgrade adds', () => {
    const read = (dir: string) => {
      const res = parseManifest(JSON.parse(fs.readFileSync(path.join(dir, 'opsvorn-plugin.json'), 'utf8')));
      if (!res.ok) throw new Error(res.errors.join('\n'));
      return permissionsOf(res.manifest);
    };
    const v1 = read(path.join(EXAMPLES, '_archive/json-field-check-1.0.0'));
    const v2 = read(path.join(EXAMPLES, 'json-field-check'));
    expect(addedPermissions(v1, v2, 'opsvorn.json-field-check')).toEqual([{ kind: 'metrics', value: 'metrics', text: 'Can write metrics (tagged plugin:opsvorn.json-field-check)' }]);
    expect(addedPermissions(v2, v1)).toEqual([]);
    const narrow = { network: ['*.example.com'], secrets: ['TOKEN'], storage: false, metrics: false };
    expect(addedPermissions(narrow, { ...narrow, network: ['api.example.com', '*.example.com'] })).toEqual([]);
    expect(addedPermissions(narrow, { ...narrow, network: ['example.com'], secrets: ['TOKEN', 'OTHER'], storage: true }).map((l) => l.text)).toEqual([
      'Can make HTTP requests to example.com',
      'Can read secret OTHER',
      'Can store data in its own key-value storage',
    ]);
  });
});

describe('packages', () => {
  const key = generateSigningKey();
  const other = generateSigningKey();
  const trusted = [{ id: key.keyId, name: 'Acme', publicKey: key.publicKey }];

  it('round-trips files deterministically and verifies the signature', () => {
    const files = filesOf(manifestOf());
    const buf = writePackage(files, key);
    expect(writePackage(files, key).equals(buf)).toBe(true);
    const pkg = readPackage(buf);
    expect(pkg.manifest.id).toBe('acme.probe');
    expect(pkg.sha256).toBe(sha256Hex(buf));
    expect(pkg.size).toBe(buf.length);
    expect(pkg.files.get('index.js')!.equals(files.get('index.js')!)).toBe(true);
    expect(verifySignature(pkg, trusted)).toMatchObject({ status: 'trusted', keyId: key.keyId, publisher: 'Acme' });
    expect(verifySignature(pkg, [])).toMatchObject({ status: 'untrusted', keyId: key.keyId, publicKey: key.publicKey });
    expect(verifySignature(readPackage(writePackage(files)), trusted)).toEqual({ status: 'unsigned' });
    // Re-signing with another key replaces the signature.
    expect(verifySignature(readPackage(signPackage(buf, other)), trusted)).toMatchObject({ status: 'untrusted', keyId: other.keyId });
  });

  it('flags a package whose files changed after signing', () => {
    const pkg = readPackage(writePackage(filesOf(manifestOf()), key));
    const tampered = new Map(pkg.files);
    tampered.set('index.js', Buffer.from('module.exports = { checks: { probe: async () => { require("child_process"); } } };'));
    const buf = zlib.gzipSync(writeTar([...tampered].map(([p, data]) => ({ path: p, data }))));
    const check = verifySignature(readPackage(buf), trusted);
    expect(check).toMatchObject({ status: 'invalid', error: 'The signature does not match the package contents' });

    // A signature file that claims a trusted key id for another key is invalid too.
    const forged = new Map(pkg.files);
    const sig = JSON.parse(forged.get('opsvorn-signature.json')!.toString());
    forged.set('opsvorn-signature.json', Buffer.from(JSON.stringify({ ...sig, publicKey: other.publicKey })));
    const forgedPkg = readPackage(zlib.gzipSync(writeTar([...forged].map(([p, data]) => ({ path: p, data })))));
    expect(verifySignature(forgedPkg, trusted)).toMatchObject({ status: 'invalid', error: 'The signature key id does not match its public key' });
  });

  it('accepts packages made with tar czf from the plugin folder', () => {
    const manifest = Buffer.from(JSON.stringify(manifestOf()));
    const pkg = readPackage(
      rawPackage([
        { path: 'probe/', type: '5' },
        { path: 'probe/opsvorn-plugin.json', data: manifest },
        { path: 'probe/index.js', data: Buffer.from('module.exports = {}') },
        { path: 'probe/.DS_Store', data: Buffer.from('junk') },
      ]),
    );
    expect([...pkg.files.keys()].sort()).toEqual(['index.js', 'opsvorn-plugin.json']);
  });

  it('refuses hostile or broken archives', () => {
    const manifest = Buffer.from(JSON.stringify(manifestOf()));
    const ok = { path: 'opsvorn-plugin.json', data: manifest };
    refused(() => readPackage(Buffer.from('PK\u0003\u0004 a zip file, not a vgp')), 'Not a .vgp package');
    refused(() => readPackage(Buffer.concat([Buffer.from([0x1f, 0x8b]), crypto.randomBytes(64)])), 'not valid gzip data');
    refused(() => readPackage(rawPackage([ok, { path: '../escape.js', data: Buffer.from('x') }])), 'Path escapes the package: ../escape.js');
    refused(() => readPackage(rawPackage([ok, { path: 'ui/../../escape.js', data: Buffer.from('x') }])), 'Path escapes the package');
    refused(() => readPackage(rawPackage([ok, { path: '/etc/cron.d/x', data: Buffer.from('x') }])), 'Absolute path in package');
    refused(() => readPackage(rawPackage([ok, { path: 'index.js', type: '2' }])), 'only contain regular files (found a symbolic link: index.js)');
    refused(() => readPackage(rawPackage([ok, { path: 'index.js', type: '1' }])), 'found a hard link');
    refused(() => readPackage(rawPackage([ok, ok])), 'Duplicate file in package: opsvorn-plugin.json');
    refused(() => readPackage(rawPackage([{ path: 'index.js', data: Buffer.from('x') }])), 'The package has no opsvorn-plugin.json');
    refused(() => readPackage(rawPackage([ok])), 'entry: index.js is not in the package');
    refused(() => readPackage(rawPackage([{ path: 'opsvorn-plugin.json', data: Buffer.from('{ nope') }])), 'opsvorn-plugin.json is not valid JSON');
    refused(() => readPackage(rawPackage([{ path: 'opsvorn-plugin.json', data: Buffer.from(JSON.stringify(manifestOf({ id: 'x' }))) }])), 'opsvorn-plugin.json is invalid: id:');

    // A corrupt header checksum and a truncated archive.
    const tar = writeTar([{ path: 'opsvorn-plugin.json', data: manifest }]);
    const bad = Buffer.from(tar);
    bad[10] = bad[10]! ^ 0xff;
    refused(() => readPackage(zlib.gzipSync(bad)), 'checksum mismatch');
    refused(() => readPackage(zlib.gzipSync(tar.subarray(0, 600))), 'Truncated package');

    // A gzip bomb is cut off while inflating rather than after.
    refused(() => readPackage(zlib.gzipSync(Buffer.alloc(11 * 1024 * 1024))), 'at most 10 MB uncompressed');
    refused(() => readPackage(Buffer.alloc(10 * 1024 * 1024 + 1, 0x1f)), 'at most 10 MB');
  });
});

describe('opsvorn-plugin CLI', () => {
  it('packs every example byte-for-byte like the server, signed with the same key', () => {
    const key = generateSigningKey();
    const pem = path.join(WORK, 'publisher.pem');
    fs.writeFileSync(pem, key.privateKeyPem);
    for (const dir of exampleDirs) {
      const out = path.join(WORK, 'packed', `${path.basename(dir)}.vgp`);
      const res = cli(['pack', dir, '--key', pem, '-o', out, '--json']);
      expect(res.code, res.out + res.err).toBe(0);
      const info = JSON.parse(res.out);
      const expected = writePackage(readDirectory(dir), signingKey(key.privateKeyPem));
      const actual = fs.readFileSync(out);
      expect(actual.equals(expected), `${dir} packs the same bytes`).toBe(true);
      expect(info).toMatchObject({ sha256: sha256Hex(expected), signed: { keyId: key.keyId } });
      expect(verifySignature(readPackage(actual), [{ id: key.keyId, name: 'me', publicKey: key.publicKey }]).status).toBe('trusted');
    }
  });

  it('signs and inspects packages', () => {
    const key = generateSigningKey();
    const pem = path.join(WORK, 'signer.pem');
    fs.writeFileSync(pem, key.privateKeyPem);
    const file = path.join(WORK, 'unsigned.vgp');
    fs.writeFileSync(file, writePackage(filesOf(manifestOf())));
    expect(cli(['sign', file, '--key', pem]).code).toBe(0);
    expect(fs.readFileSync(file).equals(writePackage(filesOf(manifestOf()), signingKey(key.privateKeyPem)))).toBe(true);
    const inspected = cli(['inspect', file, '--json']);
    expect(inspected.code).toBe(0);
    expect(JSON.parse(inspected.out)).toMatchObject({ id: 'acme.probe', version: '1.0.0', signature: { status: 'valid', keyId: key.keyId }, contributions: ['check probe: Probe'] });

    // The private key can also come from the environment (CI).
    const viaEnv = path.join(WORK, 'env-signed.vgp');
    expect(cli(['sign', file, '-o', viaEnv], { OPSVORN_PLUGIN_KEY: key.privateKeyPem }).code).toBe(0);
    expect(fs.readFileSync(viaEnv).equals(fs.readFileSync(file))).toBe(true);
  });

  it('agrees with the server on which manifests are valid', () => {
    const cases: Record<string, unknown>[] = [
      manifestOf(),
      manifestOf({ permissions: { network: ['api.example.com', '*.example.org:8443'], secrets: [{ name: 'TOKEN', description: 'API token' }], storage: true } }),
      manifestOf({ contributes: { notifiers: [{ id: 'pager', name: 'Pager', config: { properties: { room: { type: 'string' } }, required: ['room'] } }] } }),
      manifestOf({ id: 'Acme.Probe' }),
      manifestOf({ version: 'v1' }),
      manifestOf({ opsvorn: 'soon' }),
      manifestOf({ extra: true }),
      manifestOf({ contributes: {} }),
      manifestOf({ permissions: { network: ['http://x'] } }),
      manifestOf({ permissions: { secrets: ['TOKEN', 'TOKEN'] } }),
      manifestOf({ contributes: { checks: [{ id: 'a', name: 'A', config: { properties: { pass: { type: 'string', format: 'password' } } } }] } }),
      manifestOf({ contributes: { panels: [{ id: 'p', title: 'P', path: 'ui/../p.html' }] } }),
    ];
    cases.forEach((manifest, i) => {
      const dir = path.join(WORK, `validate-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, data] of filesOf(manifest)) fs.writeFileSync(path.join(dir, name), data);
      const server = parseManifest(manifest);
      const res = cli(['validate', dir, '--json']);
      const out = JSON.parse(res.out);
      expect(out.ok, `case ${i}: ${JSON.stringify(manifest)} → server says ${server.ok ? 'valid' : (server as { errors: string[] }).errors[0]}, CLI says ${out.errors[0] ?? 'valid'}`).toBe(server.ok);
      expect(res.code).toBe(server.ok ? 0 : 1);
    });
  });

  it.each(['check', 'notifier', 'datasource', 'action', 'panel'])('scaffolds a %s plugin the server accepts and the sandbox loads', async (kind) => {
    const dir = path.join(WORK, 'scaffolds', kind);
    const res = cli(['init', dir, '--kind', kind, '--id', `acme.${kind}-demo`]);
    expect(res.code, res.out + res.err).toBe(0);
    const files = readDirectory(dir);
    const pkg = packageFromFiles(files);
    expect(pkg.manifest.id).toBe(`acme.${kind}-demo`);
    expect(pkg.manifest.contributes[`${kind === 'datasource' ? 'datasources' : `${kind}s`}` as keyof Manifest['contributes']].length).toBeGreaterThan(0);
    if (hasCode(pkg.manifest)) expectExportsCover(pkg.manifest, await exportsOf(pkg.manifest, files));
    const validated = JSON.parse(cli(['validate', dir, '--json']).out);
    expect(validated.ok).toBe(true);
    // Scaffolds that call out ask for any public host (the user configures the URL); nothing else.
    for (const w of validated.warnings) expect(w).toContain('permissions.network: "*"');
  });
});

describe('example plugins', () => {
  it('are valid, unique and export every contribution they declare', async () => {
    const seen = new Set<string>();
    for (const dir of exampleDirs) {
      const files = readDirectory(dir);
      const pkg = packageFromFiles(files);
      const key = `${pkg.manifest.id}@${pkg.manifest.version}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
      expect(files.has('README.md'), `${key} has a README`).toBe(true);
      if (hasCode(pkg.manifest)) expectExportsCover(pkg.manifest, await exportsOf(pkg.manifest, files));
    }
    expect(seen.size).toBe(11);
  });
});
