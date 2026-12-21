import crypto from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { gitopsSecrets } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import { SECRET_PREFIX } from './types';
import { isPlainObject, type PathSeg } from './util';

const SEALED = 'gs:v1:';
const keyFor = (ctx: Ctx, purpose: string) => crypto.createHash('sha256').update(`vigil:gitops:${purpose}:${ctx.secret}`).digest();

export function seal(ctx: Ctx, value: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(ctx, 'seal'), iv);
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return SEALED + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

export function unseal(ctx: Ctx, stored: string): string {
  if (!stored.startsWith(SEALED)) return stored;
  const raw = Buffer.from(stored.slice(SEALED.length), 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(ctx, 'seal'), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

export const sealJson = (ctx: Ctx, value: unknown) => seal(ctx, JSON.stringify(value));
export function unsealJson<T>(ctx: Ctx, stored: string | null | undefined, fallback: T): T {
  if (!stored) return fallback;
  try {
    return JSON.parse(unseal(ctx, stored)) as T;
  } catch {
    return fallback;
  }
}

/** A stable, non-reversible stand-in for a secret value, used in diffs and hashes. */
export function secretMarker(ctx: Ctx, value: unknown): string {
  const mac = crypto.createHmac('sha256', keyFor(ctx, 'marker')).update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
  return `${SECRET_PREFIX}${mac.slice(0, 12)})`;
}

export const isMarker = (v: unknown) => typeof v === 'string' && v.startsWith(SECRET_PREFIX) && v.endsWith(')');

// ---------------------------------------------------------------- stored secrets

export const SECRET_NAME_RE = /^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$/;
export const secretBodySchema = z.object({
  name: z.string().regex(SECRET_NAME_RE, 'must be lowercase letters, digits, ".", "_" or "-"'),
  description: z.string().max(1000).optional(),
  data: z.record(z.string().min(1).max(200), z.string().max(64_000)).refine((d) => Object.keys(d).length <= 100, 'At most 100 keys'),
});
export const secretPatchSchema = z.object({
  description: z.string().max(1000).optional(),
  /** Keys set to null are removed; other keys are added or replaced. */
  data: z.record(z.string().min(1).max(200), z.string().max(64_000).nullable()).optional(),
});

export async function listSecrets(ctx: Ctx) {
  const rows = await ctx.db.select().from(gitopsSecrets).orderBy(asc(gitopsSecrets.name));
  return rows.map((r) => ({ name: r.name, description: r.description, keys: r.keys, createdAt: r.createdAt, updatedAt: r.updatedAt }));
}

export async function createSecret(ctx: Ctx, body: z.infer<typeof secretBodySchema>, userId: string | null) {
  const [existing] = await ctx.db.select({ name: gitopsSecrets.name }).from(gitopsSecrets).where(eq(gitopsSecrets.name, body.name));
  if (existing) throw conflict(`Secret "${body.name}" already exists`);
  const now = new Date();
  await ctx.db.insert(gitopsSecrets).values({
    name: body.name,
    description: body.description ?? '',
    data: sealJson(ctx, body.data),
    keys: Object.keys(body.data).sort(),
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
  });
}

export async function updateSecret(ctx: Ctx, name: string, body: z.infer<typeof secretPatchSchema>) {
  const [row] = await ctx.db.select().from(gitopsSecrets).where(eq(gitopsSecrets.name, name));
  if (!row) throw notFound('Secret');
  const data = unsealJson<Record<string, string>>(ctx, row.data, {});
  for (const [k, v] of Object.entries(body.data ?? {})) {
    if (v === null) delete data[k];
    else data[k] = v;
  }
  await ctx.db
    .update(gitopsSecrets)
    .set({ description: body.description ?? row.description, data: sealJson(ctx, data), keys: Object.keys(data).sort(), updatedAt: new Date() })
    .where(eq(gitopsSecrets.name, name));
}

/** Creates the secret or merges keys into it (null removes a key); used by `vigilctl secrets set` and importers. */
export async function upsertSecret(
  ctx: Ctx,
  name: string,
  body: z.infer<typeof secretPatchSchema>,
  userId: string | null,
): Promise<{ created: boolean; keys: string[] }> {
  const [row] = await ctx.db.select({ name: gitopsSecrets.name }).from(gitopsSecrets).where(eq(gitopsSecrets.name, name));
  if (row) {
    await updateSecret(ctx, name, body);
    const [after] = await ctx.db.select({ keys: gitopsSecrets.keys }).from(gitopsSecrets).where(eq(gitopsSecrets.name, name));
    return { created: false, keys: after?.keys ?? [] };
  }
  const data = Object.fromEntries(Object.entries(body.data ?? {}).filter((e): e is [string, string] => e[1] !== null));
  await createSecret(ctx, { name, description: body.description, data }, userId);
  return { created: true, keys: Object.keys(data).sort() };
}

export async function deleteSecret(ctx: Ctx, name: string) {
  const res = await ctx.db.delete(gitopsSecrets).where(eq(gitopsSecrets.name, name)).returning({ name: gitopsSecrets.name });
  if (!res.length) throw notFound('Secret');
}

export async function loadSecretData(ctx: Ctx): Promise<Map<string, Record<string, string>>> {
  const rows = await ctx.db.select().from(gitopsSecrets);
  return new Map(rows.map((r) => [r.name, unsealJson<Record<string, string>>(ctx, r.data, {})]));
}

// ---------------------------------------------------------------- references inside specs

export interface SecretUse {
  path: PathSeg[];
  name: string;
  key: string;
  /** Resolved value, or undefined when the secret or key is missing. */
  value?: string;
}

function parseSecretRef(v: unknown): { name: string; key: string } | null {
  if (typeof v === 'string') {
    const i = v.indexOf('/');
    return i > 0 ? { name: v.slice(0, i), key: v.slice(i + 1) } : null;
  }
  if (isPlainObject(v) && typeof v.name === 'string' && typeof v.key === 'string') return { name: v.name, key: v.key };
  return null;
}

export const isSecretRef = (v: unknown): boolean => isPlainObject(v) && Object.keys(v).length === 1 && 'secretRef' in v;

/** A binding's record of one secret reference: which stored secret key a spec path came from. */
export interface SecretRefEntry {
  name: string;
  key: string;
  path: PathSeg[] | null;
}

export const secretRefEntry = (u: Pick<SecretUse, 'name' | 'key' | 'path'>): string => JSON.stringify([u.name, u.key, u.path]);

export function parseSecretRefEntry(entry: string): SecretRefEntry | null {
  if (entry.startsWith('[')) {
    try {
      const [name, key, path] = JSON.parse(entry) as [unknown, unknown, unknown];
      if (typeof name === 'string' && typeof key === 'string') return { name, key, path: Array.isArray(path) ? (path as PathSeg[]) : null };
    } catch {
      return null;
    }
    return null;
  }
  const i = entry.indexOf('/');
  return i > 0 ? { name: entry.slice(0, i), key: entry.slice(i + 1), path: null } : null;
}
export const isEnvRef = (v: unknown): boolean => isPlainObject(v) && Object.keys(v).length === 1 && 'envRef' in v;

/**
 * Replaces `{secretRef: {name, key}}` (or `secretRef: name/key`) and `{envRef: NAME}` values with their values.
 * Missing secrets resolve to undefined values (the caller decides whether that is an error).
 */
export function resolveRefs(
  spec: unknown,
  secrets: Map<string, Record<string, string>>,
  env: Record<string, string>,
  errors: string[],
): { spec: unknown; uses: SecretUse[] } {
  const uses: SecretUse[] = [];
  const walk = (v: unknown, path: PathSeg[]): unknown => {
    if (isSecretRef(v)) {
      const ref = parseSecretRef((v as { secretRef: unknown }).secretRef);
      if (!ref) {
        errors.push(`${path.join('.') || 'spec'}: secretRef needs {name, key} or "name/key"`);
        return undefined;
      }
      const value = secrets.get(ref.name)?.[ref.key];
      uses.push({ path, ...ref, value });
      return value;
    }
    if (isEnvRef(v)) {
      const name = (v as { envRef: unknown }).envRef;
      if (typeof name !== 'string' || !(name in env)) {
        errors.push(`${path.join('.') || 'spec'}: environment value ${typeof name === 'string' ? `"${name}" ` : ''}was not provided`);
        return undefined;
      }
      return env[name];
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...path, i]));
    if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, [...path, k])]));
    return v;
  };
  return { spec: walk(spec, []), uses };
}

export const PLACEHOLDER_SECRET = 'placeholder-secret-value';

/** A stand-in that passes the usual format checks of the field it replaces (URLs, hosts, emails). */
function placeholderFor(path: PathSeg[]): string {
  const key = String([...path].reverse().find((p) => typeof p === 'string') ?? '');
  if (/url|uri|endpoint|webhook|href/i.test(key)) return 'https://placeholder.invalid/';
  if (/^(host|hostname|domain)$/i.test(key)) return 'placeholder.invalid';
  if (/email/i.test(key)) return 'placeholder@example.invalid';
  return PLACEHOLDER_SECRET;
}

/** Replaces secret and environment references with placeholder strings (offline validation). */
export function placeholderRefs(spec: unknown, errors: string[]): { spec: unknown; refs: Array<{ path: PathSeg[]; secret?: { name: string; key: string }; env?: string }> } {
  const refs: Array<{ path: PathSeg[]; secret?: { name: string; key: string }; env?: string }> = [];
  const walk = (v: unknown, path: PathSeg[]): unknown => {
    if (isSecretRef(v)) {
      const ref = parseSecretRef((v as { secretRef: unknown }).secretRef);
      if (!ref) errors.push(`${path.join('.') || 'spec'}: secretRef needs {name, key} or "name/key"`);
      else refs.push({ path, secret: ref });
      return placeholderFor(path);
    }
    if (isEnvRef(v)) {
      const name = (v as { envRef: unknown }).envRef;
      if (typeof name !== 'string' || !name) errors.push(`${path.join('.') || 'spec'}: envRef needs a variable name`);
      else refs.push({ path, env: name });
      return placeholderFor(path);
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...path, i]));
    if (isPlainObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, [...path, k])]));
    return v;
  };
  return { spec: walk(spec, []), refs };
}

export function badSecretName(name: string) {
  if (!SECRET_NAME_RE.test(name)) throw badRequest('Invalid secret name');
}
