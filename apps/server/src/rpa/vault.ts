// The RPA vault: credentials sealed with the server secret (sealValue), never returned by the API,
// and opened only to build the payload of a run of a bot allowed to read them.
import { inArray, sql } from 'drizzle-orm';
import { rpaVault } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest } from '../lib/util';
import { RPA_VAULT_FIELDS, RPA_VAULT_OPTIONAL_FIELDS, type RpaVaultType } from '../shared/rpa';
import { openValue, sealValue } from '../telemetry/intake/secrets';
import type { VaultEntryData } from './expr';
import { parseTotpSecret, totpFromKey } from './secrets';

export type VaultRow = typeof rpaVault.$inferSelect;

const MAX_FIELD_CHARS = 10_000;

export const VAULT_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;

function checkTotp(label: string, secret: string): void {
  try {
    const parsed = parseTotpSecret(secret);
    if (parsed.key.length < 5) throw new Error('the key is too short');
    totpFromKey(parsed.key, { period: parsed.period, digits: parsed.digits, algorithm: parsed.algorithm });
  } catch (err) {
    throw badRequest(`${label} is not a valid TOTP secret (base32, or an otpauth:// URI): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Validates and seals the fields of an entry. On update, fields left out (undefined) keep their
 * current value and an empty string clears an optional field.
 */
export function sealVaultFields(
  ctx: Ctx,
  type: RpaVaultType,
  input: Record<string, string | undefined>,
  current: Record<string, string> | null,
): { sealed: string; fieldNames: string[] } {
  const required = RPA_VAULT_FIELDS[type];
  const optional = RPA_VAULT_OPTIONAL_FIELDS[type];
  for (const k of Object.keys(input)) {
    if (!required.includes(k) && !optional.includes(k)) throw badRequest(`A ${type} entry has no field "${k}" (it has ${[...required, ...optional].join(', ')})`);
  }
  const fields: Record<string, string> = {};
  for (const name of [...required, ...optional]) {
    const given = input[name];
    const value = given !== undefined ? given : current?.[name];
    if (value === undefined || value === '') {
      if (required.includes(name)) throw badRequest(`The ${name} field is required`);
      continue;
    }
    if (typeof value !== 'string') throw badRequest(`The ${name} field must be text`);
    if (value.length > MAX_FIELD_CHARS) throw badRequest(`The ${name} field is longer than ${MAX_FIELD_CHARS} characters`);
    fields[name] = value;
  }
  if (type === 'totp') checkTotp('The secret', fields.secret!);
  if (fields.totp) checkTotp('The two-factor secret', fields.totp);
  return { sealed: sealValue(ctx.secret, JSON.stringify(fields)), fieldNames: Object.keys(fields) };
}

export function openVaultFields(ctx: Ctx, row: Pick<VaultRow, 'sealed'>): Record<string, string> {
  try {
    const value = JSON.parse(openValue(ctx.secret, row.sealed)) as unknown;
    return value && typeof value === 'object' ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function vaultAllows(row: Pick<VaultRow, 'access' | 'botIds'>, botId: string): boolean {
  return row.access !== 'selected' || (row.botIds ?? []).includes(botId);
}

/**
 * Opens the entries a run may read: `names` referenced by its bots, filtered by each entry's access
 * list. Every bot gets an access list (an empty one when it may read nothing).
 */
export async function vaultForRun(ctx: Ctx, names: Set<string>, botIds: string[]): Promise<{ vault: Record<string, VaultEntryData>; access: Record<string, string[]> }> {
  const access: Record<string, string[]> = Object.fromEntries(botIds.map((id) => [id, [] as string[]]));
  const vault: Record<string, VaultEntryData> = {};
  if (!names.size) return { vault, access };
  const list = await ctx.db.select().from(rpaVault).where(inArray(rpaVault.name, [...names]));
  for (const row of list) {
    const allowed = botIds.filter((id) => vaultAllows(row, id));
    if (!allowed.length) continue;
    vault[row.name] = { type: row.type, fields: openVaultFields(ctx, row) };
    for (const id of allowed) access[id]!.push(row.name);
  }
  return { vault, access };
}

export async function touchVault(ctx: Ctx, names: string[]): Promise<void> {
  if (!names.length) return;
  await ctx.db
    .update(rpaVault)
    .set({ lastUsedAt: sql`now()` })
    .where(inArray(rpaVault.name, names.slice(0, 100)));
}
