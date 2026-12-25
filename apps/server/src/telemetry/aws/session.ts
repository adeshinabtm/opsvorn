// Credentials and API clients for one AWS cloud account: its own access key, a profile or the
// default chain of the Opsvorn server, optionally with a role assumed on top (with an external id).
import { createHmac } from 'node:crypto';
import type { Ctx } from '../../engine/context';
import type { AwsAccountConfig } from '../../shared/aws';
import type { OpenCloudAccount } from '../cloud/registry';
import { AwsClient, type AwsClientOptions, type FetchLike } from './client';
import { assumeRole, type CredentialEnv, type CredentialProvider, cachedProvider, credentialCacheKey, processCredentialEnv, serverCredentials, staticCredentials } from './credentials';

/** Injection points for tests and the dev script. */
export interface AwsDeps {
  env?: CredentialEnv;
  fetch?: FetchLike;
  now?: () => number;
}

export interface AccountCredentials {
  provider: CredentialProvider;
  /** Who the API calls run as, for error messages ("role arn:…", "access key AKIA…3XYZ"). */
  principal: string;
  /** Who assumes the role (the base credentials). */
  basePrincipal: string;
  externalId: string | null;
}

/** AKIAIOSFODNN7EXAMPLE → AKIA…MPLE */
export const maskAccessKey = (id: string): string => (id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-4)}` : '…');

/** The principal the Opsvorn server runs as (OPSVORN_AWS_PRINCIPAL_ARN), trusted by polling roles. */
export function opsvornPrincipalArn(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.OPSVORN_AWS_PRINCIPAL_ARN?.trim();
  return v && /^arn:aws(-cn|-us-gov)?:(iam|sts)::\d{12}:/.test(v) ? v : null;
}

/**
 * The external id of every role of a hosted organization. Opsvorn's one AWS principal serves all
 * organizations, so none of them may choose the id: it could name another organization's role.
 */
export function organizationExternalId(ctx: Ctx): string | null {
  if (!ctx.config?.organization) return null;
  return `opsvorn-${createHmac('sha256', ctx.secret).update('aws-external-id').digest('hex').slice(0, 32)}`;
}

/** The external id of an account's role: its configured one, or one derived from the server secret. */
export function awsExternalId(ctx: Ctx, cloudAccountId: string, config: Pick<AwsAccountConfig, 'roleExternalId'>): string {
  const organization = organizationExternalId(ctx);
  if (organization) return organization;
  if (config.roleExternalId) return config.roleExternalId;
  return `opsvorn-${createHmac('sha256', ctx.secret).update(`aws-external-id:${cloudAccountId}`).digest('hex').slice(0, 32)}`;
}

const MAX_CACHED = 500;
const roleProviders = new Map<string, CredentialProvider>();

export function accountCredentials(ctx: Ctx, account: OpenCloudAccount, config: AwsAccountConfig, deps: AwsDeps = {}): AccountCredentials {
  const env = deps.env ?? processCredentialEnv();
  const s = account.secrets;
  const keyed = Boolean(s.accessKeyId && s.secretAccessKey);
  const base = keyed ? staticCredentials(s.accessKeyId!, s.secretAccessKey!, s.sessionToken, `access key ${maskAccessKey(s.accessKeyId!)}`) : serverCredentials(config.profile, env);
  const basePrincipal = keyed
    ? `access key ${maskAccessKey(s.accessKeyId!)}`
    : config.profile
      ? `profile "${config.profile}" of the Opsvorn server`
      : (opsvornPrincipalArn(env.env) ?? "the Opsvorn server's AWS credentials");
  if (!config.roleArn) return { provider: base, principal: basePrincipal, basePrincipal, externalId: null };

  const externalId = awsExternalId(ctx, account.id, config);
  const key = credentialCacheKey([account.id, s.accessKeyId, s.secretAccessKey, s.sessionToken, config.profile, config.roleArn, externalId, config.endpointUrl, config.regions[0]]);
  let provider = roleProviders.get(key);
  if (!provider) {
    const roleArn = config.roleArn;
    provider = cachedProvider(() =>
      assumeRole({ ...env, fetch: deps.fetch ?? env.fetch }, base, {
        roleArn,
        externalId,
        sessionName: `opsvorn-${account.id ? account.id.slice(0, 8) : 'test'}`,
        region: config.regions[0] ?? 'us-east-1',
        endpointUrl: config.endpointUrl,
      }),
    );
    roleProviders.set(key, provider);
    while (roleProviders.size > MAX_CACHED) roleProviders.delete(roleProviders.keys().next().value as string);
  }
  return { provider, principal: `role ${config.roleArn}`, basePrincipal, externalId };
}

/** Forgets cached role credentials (tests). */
export function resetAwsSessions(): void {
  roleProviders.clear();
}

export function regionClient(
  region: string,
  creds: AccountCredentials,
  config: AwsAccountConfig,
  deps: AwsDeps,
  signal: AbortSignal,
  opts: Pick<AwsClientOptions, 'maxAttempts' | 'timeoutMs' | 'baseDelayMs'> = {},
): AwsClient {
  return new AwsClient({ region, credentials: creds.provider, endpointUrl: config.endpointUrl, fetch: deps.fetch, signal, ...opts });
}
