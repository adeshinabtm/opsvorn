// The Node.js SDK download: the deterministic npm tarball built from packages/sdk-node and the
// public /sdk/node routes that serve it.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SdkPackageMissingError, SdkTarballCache, buildSdkTarball, sdkNodeDir, tarArchive, tarballFilename, type SdkTarball } from '../src/sdk/node';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const SDK_DIR = fileURLToPath(new URL('../../../packages/sdk-node', import.meta.url));
// Fixture packages live in the (git-ignored) test-results directory.
const SCRATCH = fileURLToPath(new URL(`../test-results/sdk-node-tarball-${process.pid}`, import.meta.url));

interface TarEntry {
  path: string;
  mode: string;
  mtime: number;
  type: string;
  data: Buffer;
}

/** Minimal ustar reader that also verifies every header checksum. */
function untar(tgz: Buffer): TarEntry[] {
  const buf = zlib.gunzipSync(tgz);
  const out: TarEntry[] = [];
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const field = (start: number, len: number) => h.toString('utf8', start, start + len).replace(/\0[\s\S]*$/, '');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
    expect(parseInt(field(148, 8).trim(), 8)).toBe(sum);
    const size = parseInt(field(124, 12), 8);
    const prefix = field(345, 155);
    out.push({
      path: prefix ? `${prefix}/${field(0, 100)}` : field(0, 100),
      mode: field(100, 8),
      mtime: parseInt(field(136, 12), 8),
      type: field(156, 1),
      data: buf.subarray(off + 512, off + 512 + size),
    });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

let fixtures = 0;
async function fixturePackage(files: Record<string, string>, pkg: Json | string): Promise<string> {
  const dir = path.join(SCRATCH, `pkg-${++fixtures}`);
  await fs.mkdir(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), content);
  }
  await fs.writeFile(path.join(dir, 'package.json'), typeof pkg === 'string' ? pkg : JSON.stringify(pkg));
  return dir;
}

afterAll(async () => {
  await fs.rm(SCRATCH, { recursive: true, force: true });
});

describe('SDK tarball', () => {
  it('packs packages/sdk-node deterministically, like npm pack', async () => {
    expect(sdkNodeDir()).toBe(SDK_DIR);
    const a = await buildSdkTarball(SDK_DIR);
    const b = await buildSdkTarball(SDK_DIR);
    expect(a.data.equals(b.data)).toBe(true);

    const pkg = JSON.parse(await fs.readFile(path.join(SDK_DIR, 'package.json'), 'utf8'));
    expect(a).toMatchObject({ name: '@opsvorn/sdk-node', version: pkg.version, node: pkg.engines.node, filename: `opsvorn-sdk-node-${pkg.version}.tgz` });
    expect(a.integrity).toBe(`sha512-${createHash('sha512').update(a.data).digest('base64')}`);
    expect(a.shasum).toBe(createHash('sha1').update(a.data).digest('hex'));
    expect(a.etag).toMatch(/^"[\w-]{43}"$/);
    expect([a.data[0], a.data[1], a.data[9]]).toEqual([0x1f, 0x8b, 3]);

    const entries = untar(a.data);
    const paths = entries.map((e) => e.path);
    expect(paths.every((p) => p.startsWith('package/'))).toBe(true);
    for (const file of ['package.json', 'README.md', 'index.js', 'index.mjs', 'index.d.ts', 'register.cjs', 'register.mjs', 'lib/tracer.js', 'lib/integrations/express.js']) {
      expect(paths).toContain(`package/${file}`);
    }
    expect(paths.filter((p) => /^package\/(test|examples|bench|node_modules)\//.test(p))).toEqual([]);
    expect(entries.every((e) => e.mode === '0000644' && e.type === '0' && e.mtime === 499162500)).toBe(true);
    expect(entries.find((e) => e.path === 'package/package.json')!.data.equals(await fs.readFile(path.join(SDK_DIR, 'package.json')))).toBe(true);
    expect(a.files).toBe(entries.length);
    expect(a.unpackedSize).toBe(entries.reduce((n, e) => n + e.data.length, 0));
  });

  it('selects files with npm rules: files globs and exclusions, main, readme and license', async () => {
    const long = `lib/${'nested-directory/'.repeat(6)}a-file-with-a-rather-long-name.js`;
    const dir = await fixturePackage(
      {
        'README.md': '# demo',
        LICENSE: 'MIT',
        'CHANGELOG.md': 'not listed',
        'main.js': 'module.exports = 1;',
        'lib/a.js': 'excluded by !lib/a.js',
        'lib/b.js': 'b',
        [long]: 'long path',
        'lib/node_modules/dep/index.js': 'never packed',
        'lib/.DS_Store': 'never packed',
        'dist/x.d.ts': 'types',
        'dist/x.js.map': 'not matched',
        'test/a.test.js': 'not listed',
        '.npmrc': 'never packed',
        'docs/readme.md': 'not at the root',
      },
      { name: '@acme/demo', version: '1.2.3-beta.1', description: 'Demo', main: 'main', engines: { node: '>=20' }, files: ['lib/', './dist/*.d.ts', '../outside', '!lib/a.js'] },
    );
    await fs.symlink(path.join(dir, 'lib/b.js'), path.join(dir, 'lib/link.js'));

    const t = await buildSdkTarball(dir);
    const entries = untar(t.data);
    expect(long.length).toBeGreaterThan(100);
    expect(entries.map((e) => e.path)).toEqual(['LICENSE', 'README.md', 'dist/x.d.ts', 'lib/b.js', long, 'main.js', 'package.json'].sort().map((p) => `package/${p}`));
    expect(entries.find((e) => e.path === `package/${long}`)!.data.toString()).toBe('long path');
    expect(t).toMatchObject({ name: '@acme/demo', version: '1.2.3-beta.1', description: 'Demo', node: '>=20', filename: 'acme-demo-1.2.3-beta.1.tgz', files: 7 });
  });

  it('packs everything but ignored names without a files list', async () => {
    const dir = await fixturePackage(
      { 'a.js': 'a', 'sub/b.js': 'b', 'sub/.DS_Store': 'x', 'node_modules/c/index.js': 'x', '.git/HEAD': 'x', 'package-lock.json': '{}', '.npmrc': 'x' },
      { name: 'plain', version: '2.0.0' },
    );
    const entries = untar((await buildSdkTarball(dir)).data);
    expect(entries.map((e) => e.path)).toEqual(['package/a.js', 'package/package.json', 'package/sub/b.js']);
  });

  it('rejects unusable packages', async () => {
    await expect(buildSdkTarball(path.join(SCRATCH, 'missing'))).rejects.toThrow(SdkPackageMissingError);
    await expect(buildSdkTarball(await fixturePackage({}, '{ nope'))).rejects.toThrow(/invalid package.json/);
    await expect(buildSdkTarball(await fixturePackage({}, { name: 'x', version: 'latest' }))).rejects.toThrow(/no valid version/);
    await expect(buildSdkTarball(await fixturePackage({}, { version: '1.0.0' }))).rejects.toThrow(/no name/);
  });

  it('writes ustar archives with padding and long-path prefixes', () => {
    const exact = Buffer.alloc(512, 1);
    const tgz = zlib.gzipSync(tarArchive([{ path: 'empty', data: Buffer.alloc(0) }, { path: 'exact', data: exact }, { path: `${'d'.repeat(120)}/file`, data: Buffer.from('x') }]));
    const entries = untar(tgz);
    expect(entries.map((e) => [e.path, e.data.length])).toEqual([
      ['empty', 0],
      ['exact', 512],
      [`${'d'.repeat(120)}/file`, 1],
    ]);
    expect(() => tarArchive([{ path: 'f'.repeat(120), data: Buffer.alloc(0) }])).toThrow(/too long/);
    expect(tarballFilename('plain', '1.0.0')).toBe('plain-1.0.0.tgz');
  });

  it('caches the tarball and rebuilds only when a packed file changes', async () => {
    const dir = await fixturePackage({ 'index.js': 'one' }, { name: 'cached', version: '1.0.0' });
    const cache = new SdkTarballCache(() => dir, 0);
    const [a, b] = await Promise.all([cache.get(), cache.get()]);
    expect(a).toBe(b);
    expect(await cache.get()).toBe(a);

    await fs.writeFile(path.join(dir, 'index.js'), 'two!');
    const c = await cache.get();
    expect(c).not.toBe(a);
    expect(untar(c.data).find((e) => e.path === 'package/index.js')!.data.toString()).toBe('two!');

    const lazy = new SdkTarballCache(() => dir, 60_000);
    const first = await lazy.get();
    await fs.writeFile(path.join(dir, 'index.js'), 'three');
    expect(await lazy.get()).toBe(first);

    await fs.rm(dir, { recursive: true });
    await expect(cache.get()).rejects.toThrow(SdkPackageMissingError);
  });
});

describe('/sdk/node routes', () => {
  let h: Harness;
  let sdk: SdkTarball;
  const get = (url: string, headers: Record<string, string> = {}) => h.opsvorn.app.inject({ method: 'GET', url, headers });

  beforeAll(async () => {
    h = await bootIntake();
    sdk = await buildSdkTarball(SDK_DIR);
  });

  afterAll(async () => {
    await h?.close();
  });

  it('describes the package and how to install it, without signing in', async () => {
    const res = await get('/sdk/node');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.json()).toEqual({
      name: '@opsvorn/sdk-node',
      version: sdk.version,
      tarball: `http://opsvorn.test/sdk/node/${sdk.filename}`,
      latest: 'http://opsvorn.test/sdk/node/latest.tgz',
      install: `npm install http://opsvorn.test/sdk/node/${sdk.filename}`,
      integrity: sdk.integrity,
      shasum: sdk.shasum,
      size: sdk.data.length,
      unpackedSize: sdk.unpackedSize,
      files: sdk.files,
      node: sdk.node,
    });
  });

  it('serves the tarball as latest.tgz and under its versioned name', async () => {
    for (const [file, cacheControl] of [
      ['latest.tgz', 'no-cache'],
      [sdk.filename, 'public, max-age=300'],
    ] as const) {
      const res = await get(`/sdk/node/${file}`);
      expect(res.statusCode).toBe(200);
      expect(res.headers).toMatchObject({
        'content-type': 'application/gzip',
        'content-disposition': `attachment; filename="${sdk.filename}"`,
        'cache-control': cacheControl,
        etag: sdk.etag,
      });
      expect(res.rawPayload.equals(sdk.data)).toBe(true);
    }
    const head = await h.opsvorn.app.inject({ method: 'HEAD', url: '/sdk/node/latest.tgz' });
    expect(head.statusCode).toBe(200);
    expect(head.headers.etag).toBe(sdk.etag);
  });

  it('answers conditional requests with 304', async () => {
    for (const tag of [sdk.etag, `W/${sdk.etag}`, `"other", ${sdk.etag}`, '*']) {
      const res = await get('/sdk/node/latest.tgz', { 'if-none-match': tag });
      expect(res.statusCode).toBe(304);
      expect(res.body).toBe('');
    }
    expect((await get(`/sdk/node/${sdk.filename}`, { 'if-none-match': '"other"' })).statusCode).toBe(200);
  });

  it('404s for versions this server does not have', async () => {
    const res = await get('/sdk/node/opsvorn-sdk-node-0.0.0.tgz');
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain(sdk.filename);
    expect((await get('/sdk/node/package.json')).statusCode).toBe(404);
  });

  it('404s with one warning while the package is missing, and recovers', async () => {
    const warn = vi.spyOn(h.opsvorn.ctx.log, 'warn');
    process.env.OPSVORN_SDK_NODE_DIR = path.join(SCRATCH, 'not-here');
    try {
      // The routes look at the package again at most every 2 s.
      await new Promise((resolve) => setTimeout(resolve, 2100));
      const info = await get('/sdk/node');
      expect(info.statusCode).toBe(404);
      expect(info.json()).toEqual({ error: 'The Node.js SDK is not available on this server' });
      expect((await get('/sdk/node/latest.tgz')).statusCode).toBe(404);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('OPSVORN_SDK_NODE_DIR');
    } finally {
      delete process.env.OPSVORN_SDK_NODE_DIR;
      warn.mockRestore();
    }
    expect((await get('/sdk/node')).statusCode).toBe(200);
  });
});
