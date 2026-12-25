// Cloud accounts (AWS accounts, GCP projects, Azure subscriptions) that Opsvorn polls or receives
// data from. Shared by the server API and the Data sources → Cloud pages.

export const CLOUD_ACCOUNT_PROVIDERS = ['aws', 'gcp', 'azure'] as const;
export type CloudAccountProvider = (typeof CLOUD_ACCOUNT_PROVIDERS)[number];

export type CloudAccountStatus = 'pending' | 'ok' | 'error' | 'disabled';

export interface CloudAccount {
  id: string;
  provider: CloudAccountProvider;
  name: string;
  /** Provider-side id: AWS account id, GCP project id, Azure subscription id. */
  externalId: string | null;
  enabled: boolean;
  /** Non-secret settings; the shape is defined by the provider. */
  config: Record<string, unknown>;
  /** Names of the stored credentials (values are never returned). */
  secretFields: string[];
  tags: Record<string, string>;
  status: CloudAccountStatus;
  lastError: string | null;
  lastPolledAt: string | null;
  lastDataAt: string | null;
  nextPollAt: string | null;
  /** True when Opsvorn polls this provider's APIs (otherwise data is pushed to Opsvorn). */
  polled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CloudAccountInput {
  provider: CloudAccountProvider;
  name: string;
  externalId?: string | null;
  enabled?: boolean;
  config?: Record<string, unknown>;
  /**
   * Credentials. On update, a field set to a string replaces the stored value, null removes it,
   * and omitted fields keep their stored value.
   */
  secrets?: Record<string, string | null>;
  tags?: Record<string, string>;
}

export type CloudAccountUpdate = Partial<Omit<CloudAccountInput, 'provider'>>;

export interface CloudAccountCheck {
  ok: boolean;
  message: string;
  /** Provider-specific results (e.g. permissions that are missing, metrics found). */
  details?: Record<string, unknown>;
}

export interface CloudPollResult {
  ok: boolean;
  message: string;
  /** Records (metric points, log events…) collected by this poll. */
  records: number;
  durationMs: number;
}
