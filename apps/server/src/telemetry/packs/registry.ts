// The pack catalog: the built-in definitions shipped in ./catalog plus custom packs imported from
// opsvorn-pack.json files (custom_packs table). Definitions are parsed once; custom packs are cached
// per process for a minute (another instance may import one) and dropped on import / delete.
import { asc } from 'drizzle-orm';
import { customPacks } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { BUILTIN_PACKS } from './catalog';
import { zPackDefinition, type PackDef } from './model';

export interface PackEntry {
  def: PackDef;
  custom: boolean;
}

const zIssues = (e: { issues: Array<{ path: PropertyKey[]; message: string }> }) =>
  e.issues
    .slice(0, 5)
    .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`)
    .join('; ');

let builtins: { packs: PackDef[]; errors: string[] } | null = null;

/** The shipped packs. Invalid ones are left out and reported in `errors` (the tests keep that list empty). */
export function builtinPacks(): { packs: PackDef[]; errors: string[] } {
  if (builtins) return builtins;
  const packs: PackDef[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const raw of BUILTIN_PACKS) {
    const res = zPackDefinition.safeParse(raw);
    const id = (raw as { id?: string }).id ?? '?';
    if (!res.success) {
      errors.push(`${id}: ${zIssues(res.error)}`);
      continue;
    }
    if (seen.has(res.data.id)) {
      errors.push(`${id}: duplicate pack id`);
      continue;
    }
    seen.add(res.data.id);
    packs.push(res.data);
  }
  builtins = { packs, errors };
  return builtins;
}

export const isBuiltinPack = (id: string) => builtinPacks().packs.some((p) => p.id === id);

const CUSTOM_TTL_MS = 60_000;
const customCache = new WeakMap<Ctx, { at: number; packs: PackDef[] }>();

async function customPackDefs(ctx: Ctx): Promise<PackDef[]> {
  const hit = customCache.get(ctx);
  if (hit && Date.now() - hit.at < CUSTOM_TTL_MS) return hit.packs;
  const rows = await ctx.db.select({ id: customPacks.id, definition: customPacks.definition }).from(customPacks).orderBy(asc(customPacks.id));
  const packs: PackDef[] = [];
  for (const r of rows) {
    const res = zPackDefinition.safeParse(r.definition);
    if (res.success) packs.push({ ...res.data, category: 'custom' });
    else ctx.log.warn(`Custom pack ${r.id} no longer validates: ${zIssues(res.error)}`);
  }
  customCache.set(ctx, { at: Date.now(), packs });
  return packs;
}

export function invalidateCustomPacks(ctx: Ctx): void {
  customCache.delete(ctx);
}

/** Every pack, built-in first (custom packs never shadow a built-in id). */
export async function listPacks(ctx: Ctx): Promise<PackEntry[]> {
  const builtin = builtinPacks().packs;
  const ids = new Set(builtin.map((p) => p.id));
  const custom = (await customPackDefs(ctx)).filter((p) => !ids.has(p.id));
  return [...builtin.map((def) => ({ def, custom: false })), ...custom.map((def) => ({ def, custom: true }))];
}

export async function findPack(ctx: Ctx, id: string): Promise<PackEntry | null> {
  const builtin = builtinPacks().packs.find((p) => p.id === id);
  if (builtin) return { def: builtin, custom: false };
  const custom = (await customPackDefs(ctx)).find((p) => p.id === id);
  return custom ? { def: custom, custom: true } : null;
}
