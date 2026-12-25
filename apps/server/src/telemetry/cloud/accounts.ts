// Shared storage for cloud accounts: row conversion, credential sealing and validation against
// the provider module. Provider areas only implement a CloudProviderModule (see registry.ts).
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { formatZodError } from '../../checks';
import { cloudAccounts } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, errorMessage } from '../../lib/util';
import type { CloudAccount, CloudAccountProvider, CloudAccountStatus } from '../../shared/cloud';
import { openValue, sealValue } from '../intake/secrets';
import { cloudProviderModule, type CloudProviderModule, type OpenCloudAccount } from './registry';

export type CloudAccountRow = typeof cloudAccounts.$inferSelect;

export class CloudSecretsError extends Error {}

/** Decrypts an account's credentials; throws CloudSecretsError when the instance secret changed. */
export function openSecrets(ctx: Ctx, stored: string | null): Record<string, string> {
  if (!stored) return {};
  try {
    const value = JSON.parse(openValue(ctx.secret, stored)) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
  } catch (err) {
    throw new CloudSecretsError(`The stored credentials could not be decrypted (${errorMessage(err)}); enter them again`);
  }
}

export function sealSecrets(ctx: Ctx, secrets: Record<string, string>): string | null {
  return Object.keys(secrets).length ? sealValue(ctx.secret, JSON.stringify(secrets)) : null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toCloudAccount(ctx: Ctx, row: CloudAccountRow): CloudAccount {
  let secretFields: string[] = [];
  let lastError = row.lastError;
  try {
    secretFields = Object.keys(openSecrets(ctx, row.secrets)).sort();
  } catch (err) {
    lastError = errorMessage(err);
  }
  return {
    id: row.id,
    provider: row.provider as CloudAccountProvider,
    name: row.name,
    externalId: row.externalId,
    enabled: row.enabled,
    config: row.config,
    secretFields,
    tags: row.tags,
    status: (row.enabled ? row.status : 'disabled') as CloudAccountStatus,
    lastError,
    lastPolledAt: iso(row.lastPolledAt),
    lastDataAt: iso(row.lastDataAt),
    nextPollAt: iso(row.nextPollAt),
    polled: Boolean(cloudProviderModule(row.provider as CloudAccountProvider)?.poll),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function openCloudAccount(ctx: Ctx, row: CloudAccountRow): OpenCloudAccount {
  const { secretFields: _secretFields, ...account } = toCloudAccount(ctx, row);
  return { ...account, secrets: openSecrets(ctx, row.secrets) };
}

export function requireModule(provider: CloudAccountProvider): CloudProviderModule {
  const module = cloudProviderModule(provider);
  if (!module) throw badRequest(`${provider} accounts are not available in this build`);
  return module;
}

function check<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (!r.success) throw badRequest(`Invalid ${what}: ${formatZodError(r.error)}`);
  return r.data;
}

/** Applies an update to stored credentials: strings replace, null removes, omitted keeps. */
export function mergeSecrets(stored: Record<string, string>, patch: Record<string, string | null> | undefined): Record<string, string> {
  const out = { ...stored };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === null || v === '') delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Validates config and credentials with the provider module; returns the normalized values. */
export function validateAccount(
  ctx: Ctx,
  module: CloudProviderModule,
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): { config: Record<string, unknown>; secrets: Record<string, string> } {
  const valid = { config: check(module.config, config, 'settings'), secrets: check(module.secrets, secrets, 'credentials') };
  // A hosted worker only calls the providers' own APIs: an address chosen by a customer could be one of Opsvorn's.
  const problem = ctx.config.organization && (valid.config.endpointUrl ? 'Custom API endpoints are not available.' : module.hostedProblem?.(valid.config, valid.secrets));
  if (problem) throw badRequest(problem);
  return valid;
}

export async function loadCloudAccount(ctx: Ctx, id: string): Promise<CloudAccountRow | undefined> {
  const [row] = await ctx.db.select().from(cloudAccounts).where(eq(cloudAccounts.id, id));
  return row;
}

/** Records the outcome of a poll or a push (lastDataAt) on the account. */
export async function markCloudAccount(
  ctx: Ctx,
  id: string,
  patch: { status?: CloudAccountStatus; lastError?: string | null; polledAt?: Date; dataAt?: Date; nextPollAt?: Date | null },
): Promise<void> {
  const set: Partial<CloudAccountRow> = {};
  if (patch.status) set.status = patch.status;
  if (patch.lastError !== undefined) set.lastError = patch.lastError;
  if (patch.polledAt) set.lastPolledAt = patch.polledAt;
  if (patch.dataAt) set.lastDataAt = patch.dataAt;
  if (patch.nextPollAt !== undefined) set.nextPollAt = patch.nextPollAt;
  if (Object.keys(set).length) await ctx.db.update(cloudAccounts).set(set).where(eq(cloudAccounts.id, id));
}
