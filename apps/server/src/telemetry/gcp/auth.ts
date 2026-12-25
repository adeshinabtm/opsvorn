// Google access tokens for the GCP poller: a service-account JSON key (an RS256 JWT signed with
// node:crypto and exchanged at the key's token_uri), or the metadata server when Opsvorn runs on
// Google Cloud, optionally impersonating another service account (IAM Credentials
// generateAccessToken). Tokens are cached until five minutes before they expire.
import { createHash, createPrivateKey, type KeyObject, sign } from 'node:crypto';
import type { GcpAuthMode } from '../../shared/gcp';
import { CloudApiError, CloudHttp, joinUrl } from './http';

export const GCP_READ_SCOPES = ['https://www.googleapis.com/auth/monitoring.read', 'https://www.googleapis.com/auth/compute.readonly'];
/** Impersonation needs a source token allowed to call the IAM Credentials API. */
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const METADATA_HOST = 'http://metadata.google.internal';
const IAM_CREDENTIALS = 'https://iamcredentials.googleapis.com';
const JWT_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const REFRESH_MARGIN_MS = 5 * 60_000;
const TOKEN_LIFETIME_S = 3600;

export interface ServiceAccountKey {
  projectId: string | null;
  clientEmail: string;
  privateKeyId: string | null;
  privateKey: KeyObject;
  tokenUri: string;
}

function keyJson(text: string): Record<string, unknown> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('The service account key is not valid JSON: paste the whole key file, starting with {"type": "service_account", …');
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('The service account key must be a JSON object: paste the whole key file.');
  return json as Record<string, unknown>;
}

/** Parses a service-account JSON key; throws an explanation when it is something else. */
export function parseServiceAccountKey(text: string): ServiceAccountKey {
  const k = keyJson(text);
  if (k.type === 'external_account') {
    throw new Error(
      'This is a Workload Identity Federation configuration (type "external_account"), which Opsvorn does not support yet: create a service account key, or run Opsvorn on Google Cloud and use the metadata server.',
    );
  }
  if (k.type === 'authorized_user') {
    throw new Error('These are user credentials (from gcloud auth application-default login), not a service account key: create a key under IAM & Admin → Service accounts → Keys.');
  }
  if (k.type !== undefined && k.type !== 'service_account') throw new Error(`Unsupported credential type "${String(k.type)}": paste a service account key (type "service_account").`);
  if (typeof k.client_email !== 'string' || !k.client_email.includes('@')) throw new Error('The key has no client_email: paste the whole JSON key file.');
  if (typeof k.private_key !== 'string' || !k.private_key.includes('PRIVATE KEY')) throw new Error('The key has no private_key: paste the whole JSON key file (P12 keys are not supported).');
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(k.private_key);
  } catch (err) {
    throw new Error(`The key's private_key could not be read: ${(err as Error).message}`);
  }
  if (privateKey.asymmetricKeyType !== 'rsa') throw new Error('The private key is not an RSA key.');
  return {
    projectId: typeof k.project_id === 'string' && k.project_id ? k.project_id : null,
    clientEmail: k.client_email,
    privateKeyId: typeof k.private_key_id === 'string' && k.private_key_id ? k.private_key_id : null,
    privateKey,
    tokenUri: typeof k.token_uri === 'string' && /^https:\/\/\S+$/.test(k.token_uri) ? k.token_uri : DEFAULT_TOKEN_URI,
  };
}

/** The project of a key, without reading its private key (null when it isn't a key). */
export function keyProjectId(text: string | undefined): string | null {
  if (!text) return null;
  try {
    const k = keyJson(text);
    return typeof k.project_id === 'string' && k.project_id ? k.project_id : null;
  } catch {
    return null;
  }
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export function signJwt(claims: Record<string, unknown>, key: KeyObject, kid: string | null): string {
  const input = `${b64({ alg: 'RS256', typ: 'JWT', ...(kid && { kid }) })}.${b64(claims)}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
}

export interface GcpCredentialsSpec {
  auth: GcpAuthMode;
  /** The service-account JSON key. */
  key?: string;
  /** Service account to impersonate. */
  impersonate?: string;
  /** Replaces oauth2, metadata and iamcredentials hosts (tests, development). */
  endpointUrl?: string;
  /** OAuth scopes of the token (default the poller's read scopes); posture scanning asks for cloud-platform.read-only. */
  scopes?: string[];
}

export function gcpCredentialsFingerprint(spec: GcpCredentialsSpec): string {
  return createHash('sha256')
    .update(JSON.stringify([spec.auth, spec.key ?? '', spec.impersonate ?? '', spec.endpointUrl ?? '', ...(spec.scopes ? [spec.scopes.join(' ')] : [])]))
    .digest('hex')
    .slice(0, 32);
}

/** Hints for the token errors people hit when setting up a service account. */
const TOKEN_HINTS: Array<[RegExp, string]> = [
  [/invalid_grant.*(Invalid JWT Signature|Invalid signature)/i, 'Google rejected the key: it was deleted or disabled. Create a new key for the service account.'],
  [/invalid_grant.*(account not found|Invalid email|no such service account)/i, 'The service account no longer exists: create a new service account and key.'],
  [/invalid_grant.*(short-lived|reasonable timeframe|iat|exp)/i, "Google rejected the token's timestamps: the clock of the Opsvorn server is off, sync it (NTP)."],
  [/disabled_client|account.*disabled/i, 'The service account is disabled: enable it under IAM & Admin → Service accounts.'],
];

const IMPERSONATION_HINTS: Array<[RegExp, string]> = [
  [/iam\.serviceAccounts\.getAccessToken|PERMISSION_DENIED/i, 'Grant the caller the Service Account Token Creator role (roles/iam.serviceAccountTokenCreator) on the impersonated service account.'],
  [/SERVICE_DISABLED|has not been used|is disabled/i, 'Enable the IAM Service Account Credentials API (iamcredentials.googleapis.com) in the project of the calling service account.'],
  [/NOT_FOUND|not found|does not exist/i, 'The service account to impersonate does not exist: check its email.'],
];

function explain(err: unknown, hints: Array<[RegExp, string]>): unknown {
  if (!(err instanceof CloudApiError)) return err;
  for (const [re, hint] of hints) if (re.test(err.message)) return new CloudApiError(`${hint} (${err.message.split(/\r?\n/)[0]})`, err.status, err.code);
  return err;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/** Access tokens for one account's credentials. */
export class GcpTokenSource {
  readonly fingerprint: string;
  readonly key: ServiceAccountKey | null = null;
  private cached: CachedToken | null = null;
  private pending: Promise<string> | null = null;
  /** The metadata server answers fast or not at all. */
  private readonly metadataHttp = new CloudHttp({ ratePerMinute: 600, maxRetries: 1, timeoutMs: 5000 });

  constructor(
    private readonly spec: GcpCredentialsSpec,
    private readonly http: CloudHttp,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.fingerprint = gcpCredentialsFingerprint(spec);
    if (spec.auth === 'service_account_key') {
      if (!spec.key?.trim()) {
        throw new Error('No service account key: paste the JSON key of a service account with the Monitoring Viewer and Compute Viewer roles, or choose the metadata server when Opsvorn runs on Google Cloud.');
      }
      this.key = parseServiceAccountKey(spec.key);
    }
  }

  /** Who the poller authenticates as, for messages. */
  get principal(): string {
    const base = this.key ? `service account ${this.key.clientEmail}` : "the metadata server's service account";
    return this.spec.impersonate ? `${this.spec.impersonate} (impersonated by ${base})` : base;
  }

  async token(signal: AbortSignal): Promise<string> {
    if (this.cached && this.cached.expiresAt - REFRESH_MARGIN_MS > Date.now()) return this.cached.token;
    this.pending ??= this.fetchToken(signal)
      .then((t) => {
        this.cached = t;
        return t.token;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }

  /** Forgets the cached token (after a 401). */
  invalidate(): void {
    this.cached = null;
  }

  private async fetchToken(signal: AbortSignal): Promise<CachedToken> {
    const scopes = this.spec.impersonate ? [CLOUD_PLATFORM_SCOPE] : (this.spec.scopes ?? GCP_READ_SCOPES);
    let source: CachedToken;
    try {
      source = this.key ? await this.keyToken(this.key, scopes, signal) : await this.metadataToken(scopes, signal);
    } catch (err) {
      throw explain(err, TOKEN_HINTS);
    }
    if (!this.spec.impersonate) return source;
    try {
      return await this.impersonated(source.token, this.spec.impersonate, signal);
    } catch (err) {
      throw explain(err, IMPERSONATION_HINTS);
    }
  }

  private async keyToken(key: ServiceAccountKey, scopes: string[], signal: AbortSignal): Promise<CachedToken> {
    const iat = Math.floor(Date.now() / 1000);
    const assertion = signJwt({ iss: key.clientEmail, scope: scopes.join(' '), aud: key.tokenUri, iat, exp: iat + TOKEN_LIFETIME_S }, key.privateKey, key.privateKeyId);
    const url = this.spec.endpointUrl ? joinUrl(this.spec.endpointUrl, '/token') : key.tokenUri;
    const res = await this.http.request<{ access_token?: string; expires_in?: number | string }>(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: JWT_GRANT, assertion }).toString(),
      signal,
      unpaced: true,
      what: 'get an access token for the service account key',
    });
    return tokenOf(res.body?.access_token, res.body?.expires_in, url);
  }

  private metadataBase(): string {
    if (this.spec.endpointUrl) return this.spec.endpointUrl;
    // The variable Google's client libraries honour (e.g. a metadata emulator).
    const host = this.env.GCE_METADATA_HOST?.trim();
    return host ? `http://${host.replace(/^https?:\/\//, '')}` : METADATA_HOST;
  }

  private async metadataToken(scopes: string[], signal: AbortSignal): Promise<CachedToken> {
    const url = `${joinUrl(this.metadataBase(), '/computeMetadata/v1/instance/service-accounts/default/token')}?scopes=${encodeURIComponent(scopes.join(','))}`;
    try {
      const res = await this.metadataHttp.request<{ access_token?: string; expires_in?: number | string }>(url, {
        headers: { 'metadata-flavor': 'Google' },
        signal,
        unpaced: true,
        what: 'get a token from the metadata server',
      });
      return tokenOf(res.body?.access_token, res.body?.expires_in, url);
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 0) {
        throw new CloudApiError(
          `The metadata server is not reachable: it exists only when Opsvorn runs on Google Cloud (Compute Engine, GKE, Cloud Run). Use a service account key instead. (${err.message})`,
          0,
          err.code,
        );
      }
      throw err;
    }
  }

  private async impersonated(source: string, email: string, signal: AbortSignal): Promise<CachedToken> {
    const base = this.spec.endpointUrl ?? IAM_CREDENTIALS;
    const url = joinUrl(base, `/v1/projects/-/serviceAccounts/${encodeURIComponent(email)}:generateAccessToken`);
    const res = await this.http.request<{ accessToken?: string; expireTime?: string }>(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${source}` },
      body: { scope: this.spec.scopes ?? GCP_READ_SCOPES, lifetime: `${TOKEN_LIFETIME_S}s` },
      signal,
      unpaced: true,
      what: `impersonate ${email}`,
    });
    const token = res.body?.accessToken;
    if (!token) throw new CloudApiError(`${hostOf(url)} returned no accessToken`, res.status, 'no_token');
    const expires = Date.parse(res.body?.expireTime ?? '');
    return { token, expiresAt: Number.isFinite(expires) ? expires : Date.now() + TOKEN_LIFETIME_S * 1000 };
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the token endpoint';
  }
}

function tokenOf(token: string | undefined, expiresIn: number | string | undefined, url: string): CachedToken {
  if (!token) throw new CloudApiError(`${hostOf(url)} returned no access_token`, 200, 'no_token');
  const secs = Number(expiresIn);
  return { token, expiresAt: Date.now() + (Number.isFinite(secs) && secs > 0 ? secs : TOKEN_LIFETIME_S) * 1000 };
}
