// The built-in "Opsvorn examples" registry (builtin:sample): the example plugins in examples/plugins
// (and older versions in examples/plugins/_archive), packed on request and signed with a key derived
// from this server's secret. The key is not trusted by default, so installing an example asks the
// admin to trust it, exactly like a third-party publisher. Docker images without the examples folder
// simply show an empty registry.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { MANIFEST_FILE, authorName, parseManifest, permissionsOf, type Manifest } from './manifest';
import { readDirectory, sha256Hex, signingKeyFromSeed, writePackage, type SigningKey } from './package';
import { compareVersions } from './semver';

export const SAMPLE_PREFIX = 'builtin:sample/';
const CACHE_MS = 15_000;

/** The examples folder: OPSVORN_PLUGINS_EXAMPLES_DIR, else examples/plugins at the repository root. */
export function examplesDir(): string | null {
  const env = process.env.OPSVORN_PLUGINS_EXAMPLES_DIR?.trim();
  const candidates = env
    ? [path.resolve(env)]
    : [fileURLToPath(new URL('../../../../examples/plugins', import.meta.url)), path.resolve(process.cwd(), 'examples/plugins'), path.resolve(process.cwd(), '../../examples/plugins')];
  return candidates.find((d) => fs.existsSync(d) && fs.statSync(d).isDirectory()) ?? null;
}

/** The sample publisher key of this server (derived from its secret, so every instance agrees). */
export function sampleKey(ctx: Ctx): SigningKey {
  const seed = crypto.createHmac('sha256', ctx.secret).update('opsvorn-plugins-sample-publisher-v1').digest();
  return signingKeyFromSeed(seed);
}

interface SamplePackage {
  id: string;
  version: string;
  buf: Buffer;
  sha256: string;
  manifest: Manifest;
  icon: string | null;
}

interface SampleCache {
  at: number;
  packages: SamplePackage[];
  warnings: string[];
}

const caches = new WeakMap<Ctx, SampleCache>();

function folders(dir: string): string[] {
  const list = (d: string) => {
    try {
      return fs
        .readdirSync(d, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
        .map((e) => path.join(d, e.name))
        .filter((p) => fs.existsSync(path.join(p, MANIFEST_FILE)));
    } catch {
      return [];
    }
  };
  return [...list(dir), ...list(path.join(dir, '_archive'))];
}

function build(ctx: Ctx): SampleCache {
  const dir = examplesDir();
  const warnings: string[] = [];
  const packages: SamplePackage[] = [];
  if (!dir) return { at: Date.now(), packages, warnings: ['The examples folder is not available on this server'] };
  const key = sampleKey(ctx);
  for (const folder of folders(dir)) {
    try {
      const files = readDirectory(folder);
      const res = parseManifest(JSON.parse(files.get(MANIFEST_FILE)!.toString('utf8')));
      if (!res.ok) {
        warnings.push(`${path.basename(folder)}: ${res.errors[0]}`);
        continue;
      }
      const buf = writePackage(files, key);
      const m = res.manifest;
      const iconData = m.icon ? files.get(m.icon) : undefined;
      const icon = iconData && iconData.length <= 64 * 1024 ? `data:${m.icon!.endsWith('.svg') ? 'image/svg+xml' : 'image/png'};base64,${iconData.toString('base64')}` : null;
      packages.push({ id: m.id, version: m.version, buf, sha256: sha256Hex(buf), manifest: m, icon });
    } catch (err) {
      warnings.push(`${path.basename(folder)}: ${errorMessage(err)}`);
    }
  }
  return { at: Date.now(), packages, warnings };
}

function packagesOf(ctx: Ctx): SampleCache {
  const cached = caches.get(ctx);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached;
  const fresh = build(ctx);
  caches.set(ctx, fresh);
  return fresh;
}

/** The registry.json of the examples. */
export function sampleIndex(ctx: Ctx): { name: string; plugins: unknown[]; warnings: string[] } {
  const { packages, warnings } = packagesOf(ctx);
  const byId = new Map<string, SamplePackage[]>();
  for (const p of packages) byId.set(p.id, [...(byId.get(p.id) ?? []), p]);
  const plugins = [...byId.values()].map((versions) => {
    versions.sort((a, b) => compareVersions(b.version, a.version));
    const m = versions[0]!.manifest;
    const icon = versions[0]!.icon;
    return {
      id: m.id,
      name: m.name,
      description: m.description,
      author: authorName(m),
      categories: m.categories,
      keywords: m.keywords,
      ...(m.homepage ? { homepage: m.homepage } : {}),
      ...(icon ? { icon } : {}),
      versions: versions.map((v) => ({
        version: v.version,
        url: `${SAMPLE_PREFIX}${v.id}/${v.version}`,
        sha256: v.sha256,
        size: v.buf.length,
        opsvorn: v.manifest.opsvorn,
        permissions: permissionsOf(v.manifest),
      })),
    };
  });
  return { name: 'Opsvorn examples', plugins, warnings };
}

/** The package bytes of one example version (null when there is no such example). */
export function samplePackage(ctx: Ctx, url: string): Buffer | null {
  if (!url.startsWith(SAMPLE_PREFIX)) return null;
  const [id, version] = url.slice(SAMPLE_PREFIX.length).split('/');
  return packagesOf(ctx).packages.find((p) => p.id === id && p.version === version)?.buf ?? null;
}
