// Microsoft Entra ID access tokens for the Azure poller: a service principal's client secret, a
// managed identity (Azure Instance Metadata Service, or the App Service / Functions / Container
// Apps identity endpoint), or workload identity federation (a Kubernetes service account token
// exchanged as a client assertion). Tokens are cached per scope until five minutes before expiry.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { AzureAuthMode } from '../../shared/azure';
import { CloudApiError, CloudHttp, joinUrl } from '../gcp/http';

export const ARM_SCOPE = 'https://management.azure.com/.default';
export const METRICS_SCOPE = 'https://metrics.monitor.azure.com/.default';
const DEFAULT_AUTHORITY = 'https://login.microsoftonline.com';
const IMDS = 'http://169.254.169.254';
const REFRESH_MARGIN_MS = 5 * 60_000;
const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

export interface AzureCredentialsSpec {
  auth: AzureAuthMode;
  tenantId?: string;
  clientId?: string;
  clientSecret?: string;
  /** Replaces login.microsoftonline.com and the metadata endpoints (tests, development). */
  endpointUrl?: string;
}

export function azureCredentialsFingerprint(spec: AzureCredentialsSpec): string {
  return createHash('sha256')
    .update(JSON.stringify([spec.auth, spec.tenantId ?? '', spec.clientId ?? '', spec.clientSecret ?? '', spec.endpointUrl ?? '']))
    .digest('hex')
    .slice(0, 32);
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/** "https://management.azure.com/.default" → "https://management.azure.com/" (the v1 `resource`). */
export const resourceOfScope = (scope: string) => scope.replace(/\.default$/, '');

/** Hints for the Entra error codes people hit when setting up a service principal. */
const AADSTS_HINTS: Array<[RegExp, string]> = [
  [/AADSTS7000215/, 'The client secret is wrong: paste the secret\'s Value (shown once when it was created), not its Secret ID.'],
  [/AADSTS7000222/, 'The client secret has expired: create a new one under Certificates & secrets and update the account.'],
  [/AADSTS700016/, 'No application with this client id exists in the tenant: check the Application (client) ID and the Directory (tenant) ID.'],
  [/AADSTS90002|AADSTS900023/, 'The tenant was not found: check the Directory (tenant) ID.'],
  [/AADSTS700213|AADSTS70021|AADSTS700211/, 'No federated credential matches the token: add one to the app registration (or managed identity) whose issuer and subject match the Kubernetes service account.'],
  [/AADSTS700024|AADSTS50013/, 'The federated token was rejected (expired or not yet valid): check that the projected service account token is being refreshed.'],
  [/AADSTS50034|AADSTS50126/, 'The account was not found: use a service principal, not a user account.'],
];

export function explainEntraError(err: unknown): unknown {
  if (!(err instanceof CloudApiError)) return err;
  for (const [re, hint] of AADSTS_HINTS) if (re.test(err.message)) return new CloudApiError(`${hint} (${err.message.split(/\r?\n/)[0]})`, err.status, err.code);
  return err;
}

/** Access tokens for one account's credentials. */
export class AzureTokenSource {
  readonly fingerprint: string;
  private cached = new Map<string, CachedToken>();
  private pending = new Map<string, Promise<string>>();
  /** The metadata endpoints answer fast or not at all (off Azure, 169.254.169.254 may just hang). */
  private readonly metadataHttp = new CloudHttp({ ratePerMinute: 600, maxRetries: 1, timeoutMs: 5000 });

  constructor(
    private readonly spec: AzureCredentialsSpec,
    private readonly http: CloudHttp,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.fingerprint = azureCredentialsFingerprint(spec);
    if (spec.auth === 'client_secret') {
      if (!spec.tenantId) throw new Error('Set the Directory (tenant) ID of the service principal.');
      if (!spec.clientId) throw new Error('Set the Application (client) ID of the service principal.');
      if (!spec.clientSecret?.trim()) throw new Error('No client secret: paste the secret value of the service principal, or choose managed identity when Opsvorn runs on Azure.');
    }
    if (spec.auth === 'workload_identity') {
      if (!(spec.tenantId || env.AZURE_TENANT_ID)) throw new Error('Set the Directory (tenant) ID (or AZURE_TENANT_ID) for workload identity.');
      if (!(spec.clientId || env.AZURE_CLIENT_ID)) throw new Error('Set the Application (client) ID (or AZURE_CLIENT_ID) for workload identity.');
    }
  }

  /** Who the poller authenticates as, for messages. */
  get principal(): string {
    if (this.spec.auth === 'client_secret') return `service principal ${this.spec.clientId}`;
    if (this.spec.auth === 'workload_identity') return `workload identity ${this.spec.clientId || this.env.AZURE_CLIENT_ID}`;
    return this.spec.clientId ? `managed identity ${this.spec.clientId}` : 'the managed identity';
  }

  async token(scope: string, signal: AbortSignal): Promise<string> {
    const hit = this.cached.get(scope);
    if (hit && hit.expiresAt - REFRESH_MARGIN_MS > Date.now()) return hit.token;
    let p = this.pending.get(scope);
    if (!p) {
      p = this.fetchToken(scope, signal).finally(() => this.pending.delete(scope));
      this.pending.set(scope, p);
    }
    return p;
  }

  /** Forgets cached tokens (after a 401). */
  invalidate(): void {
    this.cached.clear();
  }

  private async fetchToken(scope: string, signal: AbortSignal): Promise<string> {
    let t: CachedToken;
    try {
      if (this.spec.auth === 'managed_identity') t = await this.managedIdentity(scope, signal);
      else t = await this.clientCredentials(scope, signal);
    } catch (err) {
      throw explainEntraError(err);
    }
    this.cached.set(scope, t);
    return t.token;
  }

  private authority(): string {
    if (this.spec.endpointUrl) return this.spec.endpointUrl;
    const host = this.spec.auth === 'workload_identity' ? this.env.AZURE_AUTHORITY_HOST?.trim() : undefined;
    return host || DEFAULT_AUTHORITY;
  }

  private async clientCredentials(scope: string, signal: AbortSignal): Promise<CachedToken> {
    const tenant = this.spec.tenantId || this.env.AZURE_TENANT_ID!;
    const clientId = this.spec.clientId || this.env.AZURE_CLIENT_ID!;
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, scope });
    if (this.spec.auth === 'workload_identity') {
      const file = this.env.AZURE_FEDERATED_TOKEN_FILE?.trim();
      if (!file) throw new CloudApiError('AZURE_FEDERATED_TOKEN_FILE is not set: enable workload identity on the pod (label azure.workload.identity/use: "true" and a service account annotated with the client id).', 0, 'no_token_file');
      let assertion: string;
      try {
        // Re-read each time: the kubelet rotates the projected token.
        assertion = (await readFile(file, 'utf8')).trim();
      } catch (err) {
        throw new CloudApiError(`Cannot read the federated token file ${file}: ${(err as Error).message}`, 0, 'no_token_file');
      }
      form.set('client_assertion_type', CLIENT_ASSERTION_TYPE);
      form.set('client_assertion', assertion);
    } else {
      form.set('client_secret', this.spec.clientSecret!.trim());
    }
    const url = joinUrl(this.authority(), `/${encodeURIComponent(tenant)}/oauth2/v2.0/token`);
    const res = await this.http.request<{ access_token?: string; expires_in?: number | string }>(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal,
      unpaced: true,
      what: 'get an Entra ID token',
    });
    return tokenOf(res.body?.access_token, Number(res.body?.expires_in));
  }

  private async managedIdentity(scope: string, signal: AbortSignal): Promise<CachedToken> {
    const resource = resourceOfScope(scope);
    const endpoint = this.spec.endpointUrl ? null : this.env.IDENTITY_ENDPOINT?.trim();
    const identityHeader = this.env.IDENTITY_HEADER?.trim();
    let url: string;
    const headers: Record<string, string> = {};
    if (endpoint && identityHeader) {
      // App Service, Functions and Container Apps
      const q = new URLSearchParams({ resource, 'api-version': '2019-08-01' });
      if (this.spec.clientId) q.set('client_id', this.spec.clientId);
      url = `${endpoint}${endpoint.includes('?') ? '&' : '?'}${q}`;
      headers['x-identity-header'] = identityHeader;
    } else {
      const q = new URLSearchParams({ 'api-version': '2018-02-01', resource });
      if (this.spec.clientId) q.set('client_id', this.spec.clientId);
      url = joinUrl(this.spec.endpointUrl ?? IMDS, `/metadata/identity/oauth2/token?${q}`);
      headers.metadata = 'true';
    }
    try {
      const res = await this.metadataHttp.request<{ access_token?: string; expires_in?: number | string; expires_on?: number | string }>(url, { headers, signal, unpaced: true, what: 'get a managed identity token' });
      const on = Number(res.body?.expires_on);
      const inSecs = Number.isFinite(on) && on > 1e9 ? on - Date.now() / 1000 : Number(res.body?.expires_in);
      return tokenOf(res.body?.access_token, inSecs);
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 0 && err.code === 'network') {
        throw new CloudApiError('The managed identity endpoint is not reachable, so Opsvorn is not running on Azure with a managed identity: use a client secret instead.', 0, 'network');
      }
      if (err instanceof CloudApiError && err.status === 400 && /identity not found|no managed identity|not.*assigned/i.test(err.message)) {
        throw new CloudApiError(`No managed identity is assigned to this machine${this.spec.clientId ? ` with client id ${this.spec.clientId}` : ''}: enable a system-assigned identity or assign the user-assigned one. (${err.message})`, 400, err.code);
      }
      throw err;
    }
  }
}

function tokenOf(token: string | undefined, expiresInSeconds: number): CachedToken {
  if (!token) throw new CloudApiError('The token response had no access token', 200, 'invalid_token_response');
  const seconds = Number.isFinite(expiresInSeconds) && expiresInSeconds > 0 ? expiresInSeconds : 3600;
  return { token, expiresAt: Date.now() + seconds * 1000 };
}
