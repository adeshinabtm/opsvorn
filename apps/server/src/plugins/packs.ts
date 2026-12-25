// Integration packs shipped inside plugins (contributes.packs): each entry points to a pack definition
// (the opsvorn-pack.json format) in the package. While the plugin is installed the pack is a custom pack
// in the catalog; upgrades replace it and uninstalling removes it, unless an admin installed the pack
// meanwhile, in which case it stays as an ordinary custom pack until they uninstall it.
import { eq, inArray } from 'drizzle-orm';
import { customPacks, packInstallations, packState } from '../db/schema';
import { getSetting, setSetting, type Ctx } from '../engine/context';
import { invalidateCustomPacks, isBuiltinPack } from '../telemetry/packs/registry';
import { validatePack } from '../telemetry/packs/validate';
import type { Manifest } from './manifest';

/** Pack id → id of the plugin that ships it. */
const OWNERS_KEY = 'plugins.packOwners';

export interface PluginPack {
  /** The contribution id, which must equal the pack definition's id. */
  id: string;
  name: string;
  version: string;
  ok: boolean;
  errors: string[];
  warnings: string[];
  definition: Record<string, unknown> | null;
}

const issueText = (i: { path: string; message: string }) => (i.path && i.path !== '(root)' ? `${i.path}: ${i.message}` : i.message);

/** Reads and validates the packs a package ships. */
export function packsOf(manifest: Manifest, files: Map<string, Buffer>): PluginPack[] {
  return manifest.contributes.packs.map((c) => {
    const base: PluginPack = { id: c.id, name: c.id, version: '', ok: false, errors: [], warnings: [], definition: null };
    const file = files.get(c.path);
    if (!file) return { ...base, errors: [`${c.path} is not in the package`] };
    let raw: unknown;
    try {
      raw = JSON.parse(file.toString('utf8'));
    } catch (err) {
      return { ...base, errors: [`${c.path} is not valid JSON: ${(err as Error).message}`] };
    }
    const res = validatePack(raw);
    const out: PluginPack = {
      ...base,
      name: res.pack?.name ?? c.id,
      version: res.pack?.version ?? '',
      errors: res.errors.slice(0, 5).map(issueText),
      warnings: res.warnings.slice(0, 5).map(issueText),
    };
    if (res.ok && res.pack && res.pack.id !== c.id) out.errors.push(`The pack's id "${res.pack.id}" must match the contribution id "${c.id}"`);
    out.ok = res.ok && out.errors.length === 0;
    if (out.ok) out.definition = raw as Record<string, unknown>;
    return out;
  });
}

async function owners(ctx: Ctx): Promise<Record<string, string>> {
  const raw = await getSetting<Record<string, unknown>>(ctx.db, OWNERS_KEY, {});
  return Object.fromEntries(Object.entries(raw && typeof raw === 'object' ? raw : {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/** Why the packs cannot be installed for this plugin (empty when they can). */
export async function packBlockers(ctx: Ctx, pluginId: string, packs: PluginPack[]): Promise<string[]> {
  if (!packs.length) return [];
  const blockers: string[] = [];
  const own = await owners(ctx);
  const existing = new Set(
    (await ctx.db.select({ id: customPacks.id }).from(customPacks).where(inArray(customPacks.id, packs.map((p) => p.id)))).map((r) => r.id),
  );
  for (const p of packs) {
    if (!p.ok) blockers.push(`Pack ${p.id} is invalid: ${p.errors[0] ?? 'unknown error'}`);
    else if (isBuiltinPack(p.id)) blockers.push(`Pack ${p.id} has the id of a built-in pack`);
    else if (own[p.id] && own[p.id] !== pluginId) blockers.push(`Pack ${p.id} is already shipped by the plugin ${own[p.id]}`);
    else if (!own[p.id] && existing.has(p.id)) blockers.push(`A custom pack with the id ${p.id} already exists; delete it before installing this plugin`);
  }
  return blockers;
}

/**
 * Makes the catalog match the packs the plugin ships now: adds or replaces them, and removes the
 * ones it no longer ships (packs an admin installed are kept, without an owner).
 */
export async function syncPluginPacks(ctx: Ctx, pluginId: string, packs: PluginPack[], userId: string | null): Promise<void> {
  const own = await owners(ctx);
  const want = new Map(packs.filter((p) => p.ok && p.definition).map((p) => [p.id, p]));
  const dropped = Object.entries(own)
    .filter(([packId, owner]) => owner === pluginId && !want.has(packId))
    .map(([packId]) => packId);
  if (!want.size && !dropped.length) return;
  for (const p of want.values()) {
    const definition = p.definition!;
    const [row] = await ctx.db.select({ id: customPacks.id }).from(customPacks).where(eq(customPacks.id, p.id));
    if (row) await ctx.db.update(customPacks).set({ definition, updatedAt: new Date() }).where(eq(customPacks.id, p.id));
    else await ctx.db.insert(customPacks).values({ id: p.id, definition, createdBy: userId });
    own[p.id] = pluginId;
  }
  for (const packId of dropped) {
    delete own[packId];
    const [inst] = await ctx.db.select({ id: packInstallations.id }).from(packInstallations).where(eq(packInstallations.packId, packId));
    if (inst) continue;
    await ctx.db.delete(customPacks).where(eq(customPacks.id, packId));
    await ctx.db.delete(packState).where(eq(packState.packId, packId));
  }
  await setSetting(ctx.db, OWNERS_KEY, own);
  invalidateCustomPacks(ctx);
}

export const removePluginPacks = (ctx: Ctx, pluginId: string) => syncPluginPacks(ctx, pluginId, [], null);

/** Ids of the packs a plugin currently ships. */
export async function packsOwnedBy(ctx: Ctx, pluginId: string): Promise<string[]> {
  return Object.entries(await owners(ctx))
    .filter(([, owner]) => owner === pluginId)
    .map(([id]) => id);
}
