// Cloud provider modules plug into the shared cloud-accounts API and poll loop.
import type { z } from 'zod';
import type { Ctx } from '../../engine/context';
import type { CloudAccount, CloudAccountCheck, CloudAccountProvider } from '../../shared/cloud';

/** An account with its credentials decrypted, handed to provider modules. */
export interface OpenCloudAccount extends Omit<CloudAccount, 'secretFields'> {
  secrets: Record<string, string>;
}

export interface CloudPollOutcome {
  /** Records collected (metric points, log events…); > 0 updates lastDataAt. */
  records: number;
  message?: string;
}

export interface CloudProviderModule {
  provider: CloudAccountProvider;
  /** Validates and normalizes `config` (non-secret settings); throw or fail parsing to reject. */
  config: z.ZodType<Record<string, unknown>>;
  /** Validates the merged credentials (after applying an update); must reject missing required fields. */
  secrets: z.ZodType<Record<string, string>>;
  /** Derives the provider-side id (e.g. from a service-account JSON) when the user left it empty. */
  externalId?(config: Record<string, unknown>, secrets: Record<string, string>): string | null;
  /** Why a hosted organization can't use these settings: they would act as the Opsvorn server itself. */
  hostedProblem?(config: Record<string, unknown>, secrets: Record<string, string>): string | null;
  /** "Test connection": checks credentials and permissions without storing data. */
  test?(ctx: Ctx, account: OpenCloudAccount, signal: AbortSignal): Promise<CloudAccountCheck>;
  /** Collects data (leader only); omit for push-only providers. Throw to mark the account as failing. */
  poll?(ctx: Ctx, account: OpenCloudAccount, signal: AbortSignal): Promise<CloudPollOutcome>;
  /** Time between polls (default 60 s, minimum 10 s). */
  intervalMs?(account: OpenCloudAccount): number;
  /** Poll timeout (default 50 s). */
  timeoutMs?: number;
}

const modules = new Map<CloudAccountProvider, CloudProviderModule>();

/** Registers (or replaces) a provider module. Provider areas call this from telemetry/cloud/modules.ts. */
export function registerCloudProvider(module: CloudProviderModule): void {
  modules.set(module.provider, module);
}

export function unregisterCloudProvider(provider: CloudAccountProvider): void {
  modules.delete(provider);
}

export function cloudProviderModule(provider: CloudAccountProvider): CloudProviderModule | undefined {
  return modules.get(provider);
}
