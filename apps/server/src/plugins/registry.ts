// Plugin registries: a registry is a registry.json listing plugins and the URL and sha256 of each
// version's .vgp (relative URLs resolve against the registry.json URL). Indexes are fetched through
// the same guarded client plugins use (public hosts only unless the admin allowed a private one) and
// cached for a few minutes; downloads are checked against the published sha256 before review.
import { z } from 'zod';
import type { Ctx } from '../engine/context';
import { HttpError, badRequest, errorMessage, notFound } from '../lib/util';
import { VERSION } from '../version';
import { fetchRaw } from './host-api';
import { PLUGIN_ID_RE, describePermissions, toPermissions, type PermissionLine } from './manifest';
import { MAX_PACKAGE_BYTES, sha256Hex } from './package';
import { SAMPLE_PREFIX, sampleIndex, samplePackage } from './sample-registry';
import { compareVersions, diffKind, isRange, isVersion, satisfies } from './semver';
import { SAMPLE_REGISTRY_URL, loadPluginsConfig, loadRegistries, type RegistryRef } from './store';
import type { AutoUpdate, PluginSource } from './manager';

const INDEX_TTL_MS = 5 * 60_000;
const MAX_INDEX_BYTES = 4 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;

const versionSchema = z
  .object({
    version: z.string().refine(isVersion, 'Invalid version'),
    url: z.string().min(1).max(2000),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex characters'),
    size: z.number().int().nonnegative().optional(),
    opsvorn: z.string().refine(isRange, 'Invalid version range').optional(),
    publishedAt: z.string().max(40).nullable().optional(),
    permissions: z.unknown().optional(),
  })
  .loose();

const entrySchema = z
  .object({
    id: z.string().regex(PLUGIN_ID_RE, 'Invalid plugin id'),
    name: z.string().trim().min(1).max(100),
    description: z.string().max(2000).optional(),
    author: z.string().max(200).optional(),
    categories: z.array(z.string().max(40)).max(10).optional(),
    keywords: z.array(z.string().max(40)).max(30).optional(),
    homepage: z.string().max(500).optional(),
    icon: z.string().max(100_000).optional(),
    versions: z.array(versionSchema).min(1).max(200),
  })
  .loose();

const indexSchema = z.object({ name: z.string().max(100).optional(), plugins: z.array(z.unknown()).max(2000) }).loose();

export interface RegistryVersion {
  version: string;
  /** Absolute URL of the .vgp (or builtin:sample/…). */
  url: string;
  sha256: string;
  size: number | null;
  opsvorn: string;
  compatible: boolean;
  publishedAt: string | null;
  permissions: PermissionLine[] | null;
}

export interface RegistryPlugin {
  id: string;
  name: string;
  description: string;
  author: string;
  categories: string[];
  keywords: string[];
  homepage: string | null;
  /** data: URL (png or svg) or null. */
  icon: string | null;
  /** Newest first. */
  versions: RegistryVersion[];
}

export interface RegistryIndex {
  registry: RegistryRef;
  name: string;
  plugins: RegistryPlugin[];
  warnings: string[];
  fetchedAt: string;
}

const cache = new WeakMap<Ctx, Map<string, { at: number; index: RegistryIndex }>>();

const ICON_RE = /^data:image\/(png|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

function resolveUrl(raw: string, base: string): string | null {
  if (raw.startsWith(SAMPLE_PREFIX)) return base === SAMPLE_REGISTRY_URL ? raw : null;
  try {
    const url = new URL(raw, base === SAMPLE_REGISTRY_URL ? undefined : base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Parses a registry.json, skipping (and reporting) entries that are invalid. */
export function parseRegistryIndex(raw: unknown, registry: RegistryRef): RegistryIndex {
  const res = indexSchema.safeParse(raw);
  if (!res.success) throw badRequest(`${registry.name}: not a registry.json (expected {"plugins": [...]})`);
  const warnings: string[] = [];
  const plugins: RegistryPlugin[] = [];
  const seen = new Set<string>();
  res.data.plugins.forEach((item, i) => {
    const e = entrySchema.safeParse(item);
    if (!e.success) {
      const issue = e.error.issues[0];
      warnings.push(`Entry ${i + 1}: ${issue ? `${issue.path.join('.') || 'entry'}: ${issue.message}` : 'invalid'}`);
      return;
    }
    const p = e.data;
    if (seen.has(p.id)) {
      warnings.push(`Entry ${i + 1}: ${p.id} is listed twice`);
      return;
    }
    seen.add(p.id);
    const versions: RegistryVersion[] = [];
    for (const v of p.versions) {
      const url = resolveUrl(v.url, registry.url);
      if (!url) {
        warnings.push(`${p.id} ${v.version}: invalid package URL`);
        continue;
      }
      const opsvorn = v.opsvorn ?? '*';
      versions.push({
        version: v.version,
        url,
        sha256: v.sha256,
        size: v.size ?? null,
        opsvorn,
        compatible: satisfies(VERSION, opsvorn),
        publishedAt: v.publishedAt ?? null,
        permissions: v.permissions && typeof v.permissions === 'object' ? describePermissions(toPermissions(v.permissions), p.id) : null,
      });
    }
    if (!versions.length) return;
    versions.sort((a, b) => compareVersions(b.version, a.version));
    plugins.push({
      id: p.id,
      name: p.name,
      description: p.description ?? '',
      author: p.author ?? '',
      categories: p.categories ?? [],
      keywords: p.keywords ?? [],
      homepage: p.homepage && /^https?:\/\//.test(p.homepage) ? p.homepage : null,
      icon: p.icon && p.icon.length <= 90_000 && ICON_RE.test(p.icon) ? p.icon : null,
      versions,
    });
  });
  return { registry, name: res.data.name || registry.name, plugins, warnings, fetchedAt: new Date().toISOString() };
}

/** GET with the guarded client (any public host; private ones only when the admin allowed them). */
export async function download(ctx: Ctx, url: string, maxBytes: number, accept: string): Promise<Buffer> {
  const cfg = await loadPluginsConfig(ctx);
  let res;
  try {
    res = await fetchRaw(
      { pluginId: 'registry', network: ['*'], privateHosts: cfg.privateHosts },
      { url, method: 'GET', headers: { accept }, body: null, timeoutMs: DOWNLOAD_TIMEOUT_MS, redirect: 'follow' },
      { maxResponseBytes: maxBytes, userAgent: `Opsvorn/${VERSION}` },
    );
  } catch (err) {
    throw new HttpError(502, `Could not download ${url}: ${errorMessage(err)}`);
  }
  if (res.status !== 200) throw new HttpError(502, `Could not download ${url}: HTTP ${res.status}`);
  return res.body;
}

/** A registry's index (cached for a few minutes unless forced). */
export async function registryIndex(ctx: Ctx, registry: RegistryRef, force = false): Promise<RegistryIndex> {
  let byUrl = cache.get(ctx);
  if (!byUrl) cache.set(ctx, (byUrl = new Map()));
  const hit = byUrl.get(registry.url);
  if (hit && !force && Date.now() - hit.at < INDEX_TTL_MS && registry.url !== SAMPLE_REGISTRY_URL) return { ...hit.index, registry };
  let index: RegistryIndex;
  if (registry.url === SAMPLE_REGISTRY_URL) {
    const sample = sampleIndex(ctx);
    index = parseRegistryIndex(sample, registry);
    index.warnings.unshift(...sample.warnings);
  } else {
    const body = await download(ctx, registry.url, MAX_INDEX_BYTES, 'application/json');
    let raw: unknown;
    try {
      raw = JSON.parse(body.toString('utf8'));
    } catch {
      throw new HttpError(502, `${registry.name}: the registry index is not valid JSON`);
    }
    index = parseRegistryIndex(raw, registry);
  }
  byUrl.set(registry.url, { at: Date.now(), index });
  return index;
}

export function forgetRegistryCache(ctx: Ctx): void {
  cache.delete(ctx);
}

/** The newest version the server can run (or the newest at all when none is compatible). */
export const newestVersion = (p: RegistryPlugin): RegistryVersion => p.versions.find((v) => v.compatible) ?? p.versions[0]!;

async function findRegistry(ctx: Ctx, registryId: string): Promise<RegistryRef> {
  const ref = (await loadRegistries(ctx)).find((r) => r.id === registryId);
  if (!ref) throw notFound('Registry');
  return ref;
}

/** Downloads one plugin version from a registry and checks it against the published sha256. */
export async function fetchFromRegistry(ctx: Ctx, registryId: string, pluginId: string, version?: string): Promise<{ buf: Buffer; source: PluginSource }> {
  const ref = await findRegistry(ctx, registryId);
  let index = await registryIndex(ctx, ref);
  let entry = index.plugins.find((p) => p.id === pluginId);
  let pick = entry && (version ? entry.versions.find((v) => v.version === version) : newestVersion(entry));
  if (!pick) {
    index = await registryIndex(ctx, ref, true);
    entry = index.plugins.find((p) => p.id === pluginId);
    pick = entry && (version ? entry.versions.find((v) => v.version === version) : newestVersion(entry));
  }
  if (!entry) throw notFound(`Plugin ${pluginId} in ${ref.name}`);
  if (!pick) throw notFound(`Version ${version} of ${pluginId}`);
  const buf = ref.url === SAMPLE_REGISTRY_URL ? samplePackage(ctx, pick.url) : await download(ctx, pick.url, MAX_PACKAGE_BYTES, 'application/octet-stream');
  if (!buf) throw notFound(`Plugin ${pluginId} ${pick.version}`);
  if (sha256Hex(buf) !== pick.sha256) throw new HttpError(502, `The download of ${pluginId} ${pick.version} does not match the sha256 the registry publishes`);
  return { buf, source: { kind: 'registry', registry: ref.id, url: pick.url } };
}

/** Downloads a .vgp from a URL (install from URL). */
export async function fetchFromUrl(ctx: Ctx, rawUrl: string): Promise<{ buf: Buffer; source: PluginSource }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw badRequest('Enter a valid http(s) URL of a .vgp package');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw badRequest('Enter a valid http(s) URL of a .vgp package');
  const buf = await download(ctx, url.toString(), MAX_PACKAGE_BYTES, 'application/octet-stream');
  return { buf, source: { kind: 'url', url: url.toString() } };
}

export interface MarketplaceItem extends RegistryPlugin {
  registry: { id: string; name: string };
  latest: RegistryVersion;
  installed: { version: string; enabled: boolean } | null;
  updateAvailable: boolean;
}

export interface Marketplace {
  items: MarketplaceItem[];
  categories: string[];
  registries: Array<{ id: string; name: string; url: string; count: number; error: string | null; warnings: string[] }>;
}

/** Everything the configured registries offer, with what is installed. */
export async function marketplace(
  ctx: Ctx,
  installed: Map<string, { version: string; enabled: boolean }>,
  opts: { q?: string; category?: string; registry?: string; refresh?: boolean } = {},
): Promise<Marketplace> {
  const refs = (await loadRegistries(ctx)).filter((r) => !opts.registry || r.id === opts.registry);
  const results = await Promise.all(
    refs.map(async (ref) => {
      try {
        return { ref, index: await registryIndex(ctx, ref, opts.refresh), error: null };
      } catch (err) {
        return { ref, index: null, error: errorMessage(err) };
      }
    }),
  );
  const q = opts.q?.trim().toLowerCase() ?? '';
  const items: MarketplaceItem[] = [];
  const categories = new Set<string>();
  for (const { ref, index } of results) {
    for (const p of index?.plugins ?? []) {
      p.categories.forEach((c) => categories.add(c));
      if (opts.category && !p.categories.includes(opts.category)) continue;
      if (q && ![p.id, p.name, p.description, p.author, ...p.keywords].some((s) => s.toLowerCase().includes(q))) continue;
      const latest = newestVersion(p);
      const inst = installed.get(p.id) ?? null;
      items.push({
        ...p,
        registry: { id: ref.id, name: ref.name },
        latest,
        installed: inst,
        updateAvailable: Boolean(inst && latest.compatible && compareVersions(latest.version, inst.version) > 0),
      });
    }
  }
  items.sort((a, b) => a.name.localeCompare(b.name) || a.registry.name.localeCompare(b.registry.name));
  return {
    items,
    categories: [...categories].sort(),
    registries: results.map(({ ref, index, error }) => ({ id: ref.id, name: ref.name, url: ref.url, count: index?.plugins.length ?? 0, error, warnings: index?.warnings.slice(0, 20) ?? [] })),
  };
}

const CHANNEL_KINDS: Record<Exclude<AutoUpdate, 'off'>, string[]> = {
  patch: ['patch'],
  minor: ['patch', 'minor'],
  major: ['patch', 'minor', 'major'],
};

/** The newest compatible version within an auto-update channel (null when the current one is newest). */
export async function autoUpdateTarget(ctx: Ctx, registryId: string, pluginId: string, current: string, mode: Exclude<AutoUpdate, 'off'>): Promise<RegistryVersion | null> {
  const ref = await findRegistry(ctx, registryId);
  const entry = (await registryIndex(ctx, ref)).plugins.find((p) => p.id === pluginId);
  if (!entry) return null;
  return (
    entry.versions.find((v) => v.compatible && compareVersions(v.version, current) > 0 && CHANNEL_KINDS[mode].includes(diffKind(current, v.version)) && !/-/.test(v.version)) ?? null
  );
}
