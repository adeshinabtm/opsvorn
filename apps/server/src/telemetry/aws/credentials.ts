// AWS credentials for the poller. An account uses its own access key, a profile of the Opsvorn
// server's shared credentials files, or the server's default chain (like the AWS SDKs):
// environment variables → shared files (AWS_PROFILE or "default") → web identity token (EKS IRSA)
// → ECS container credentials → EC2 instance metadata (IMDSv2). A role can be assumed on top with
// an external id. Temporary credentials are cached and refreshed five minutes before they expire.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { outboundGuarded, trustedFetch } from '../../lib/outbound-guard';
import { errorMessage } from '../../lib/util';
import { AwsClient, credentialsFromXml, type FetchLike, formEncode, readLimited, serviceEndpoint } from './client';
import type { AwsCredentials } from './sigv4';
import { findFirst, parseXml, textOf } from './xml';

export type CredentialProvider = () => Promise<AwsCredentials>;

export class AwsCredentialsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AwsCredentialsError';
  }
}

/** Where the chain looks; every piece is injectable for tests. */
export interface CredentialEnv {
  env: Record<string, string | undefined>;
  fetch: FetchLike;
  readFile: (path: string) => Promise<string>;
  homeDir: string;
}

export function processCredentialEnv(): CredentialEnv {
  return { env: process.env, fetch: (url, init) => (outboundGuarded() ? trustedFetch : fetch)(url, init), readFile: (p) => readFile(p, 'utf8'), homeDir: homedir() };
}

const REFRESH_BEFORE_MS = 5 * 60_000;
/** Credentials without an expiry (keys from the environment or files) are re-read this often. */
const STATIC_TTL_MS = 15 * 60_000;
const IMDS_TIMEOUT_MS = 1_000;
const CONTAINER_TIMEOUT_MS = 2_000;

const nonEmpty = (v: string | undefined | null): string | null => (v && v.trim() ? v.trim() : null);

export function staticCredentials(accessKeyId: string, secretAccessKey: string, sessionToken?: string | null, source = 'access key'): CredentialProvider {
  const creds: AwsCredentials = { accessKeyId, secretAccessKey, sessionToken: sessionToken || null, expiresAt: null, source };
  return async () => creds;
}

/** Caches a provider's credentials until shortly before they expire; concurrent callers share one refresh. */
export function cachedProvider(resolve: CredentialProvider, now: () => number = Date.now): CredentialProvider {
  let cached: { creds: AwsCredentials; refreshAt: number } | null = null;
  let inflight: Promise<AwsCredentials> | null = null;
  return async () => {
    const t = now();
    if (cached && t < cached.refreshAt) return cached.creds;
    if (!inflight) {
      inflight = resolve()
        .then((creds) => {
          const refreshAt = creds.expiresAt ? Math.max(t + 30_000, creds.expiresAt - REFRESH_BEFORE_MS) : t + STATIC_TTL_MS;
          cached = { creds, refreshAt };
          return creds;
        })
        .finally(() => {
          inflight = null;
        });
    }
    try {
      return await inflight;
    } catch (err) {
      // Keep using credentials that still work when a refresh fails.
      if (cached && cached.creds.expiresAt && cached.creds.expiresAt > now() + 30_000) return cached.creds;
      throw err;
    }
  };
}

// ---------------------------------------------------------------- environment

export function fromEnv(e: CredentialEnv): AwsCredentials | null {
  const id = nonEmpty(e.env.AWS_ACCESS_KEY_ID);
  const secret = nonEmpty(e.env.AWS_SECRET_ACCESS_KEY);
  if (!id || !secret) return null;
  const exp = Date.parse(e.env.AWS_CREDENTIAL_EXPIRATION ?? '');
  return { accessKeyId: id, secretAccessKey: secret, sessionToken: nonEmpty(e.env.AWS_SESSION_TOKEN), expiresAt: Number.isFinite(exp) ? exp : null, source: 'environment variables' };
}

// ---------------------------------------------------------------- shared files

type Ini = Map<string, Record<string, string>>;

export function parseIni(text: string): Ini {
  const out: Ini = new Map();
  let section: Record<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s/.test(raw)) continue; // nested sub-settings (s3 = …) are not needed
    const line = raw.replace(/^\s*[#;].*$/, '').trim();
    if (!line) continue;
    const head = /^\[([^\]]+)\]$/.exec(line);
    if (head) {
      const name = head[1]!.trim().replace(/\s+/g, ' ');
      section = out.get(name) ?? {};
      out.set(name, section);
      continue;
    }
    const eq = line.indexOf('=');
    if (section && eq > 0) section[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).replace(/\s+[#;].*$/, '').trim();
  }
  return out;
}

async function loadProfiles(e: CredentialEnv): Promise<{ credentials: Ini; config: Ini }> {
  const read = async (path: string) => {
    try {
      return parseIni(await e.readFile(path));
    } catch {
      return new Map() as Ini;
    }
  };
  const credentialsPath = nonEmpty(e.env.AWS_SHARED_CREDENTIALS_FILE) ?? join(e.homeDir, '.aws', 'credentials');
  const configPath = nonEmpty(e.env.AWS_CONFIG_FILE) ?? join(e.homeDir, '.aws', 'config');
  return { credentials: await read(credentialsPath), config: await read(configPath) };
}

/** Settings of a profile: the credentials file's [name] over the config file's [profile name] ([default] for default). */
function profileSettings(files: { credentials: Ini; config: Ini }, name: string): Record<string, string> | null {
  const fromConfig = files.config.get(name === 'default' ? 'default' : `profile ${name}`) ?? (name === 'default' ? files.config.get('profile default') : undefined);
  const fromCredentials = files.credentials.get(name);
  if (!fromConfig && !fromCredentials) return null;
  return { ...fromConfig, ...fromCredentials };
}

/**
 * Credentials of a profile: static keys, or role_arn assumed from source_profile, from
 * credential_source (Environment, EcsContainer, Ec2InstanceMetadata) or with web_identity_token_file.
 */
export async function fromProfile(e: CredentialEnv, name: string, depth = 0): Promise<AwsCredentials | null> {
  const files = await loadProfiles(e);
  const p = profileSettings(files, name);
  if (!p) return null;
  const region = nonEmpty(p.region) ?? nonEmpty(e.env.AWS_REGION) ?? nonEmpty(e.env.AWS_DEFAULT_REGION) ?? 'us-east-1';
  if (p.role_arn) {
    if (depth > 3) throw new AwsCredentialsError(`Profile "${name}": too many nested source_profile references`);
    const sessionName = nonEmpty(p.role_session_name) ?? 'opsvorn';
    if (p.web_identity_token_file) {
      return assumeRoleWithWebIdentity(e, { roleArn: p.role_arn, tokenFile: p.web_identity_token_file, sessionName, region });
    }
    let base: AwsCredentials | null = null;
    if (p.source_profile) {
      base = p.source_profile === name && p.aws_access_key_id ? staticFromProfile(p, name) : await fromProfile(e, p.source_profile, depth + 1);
      if (!base) throw new AwsCredentialsError(`Profile "${name}": source_profile "${p.source_profile}" was not found`);
    } else if (p.credential_source) {
      const src = p.credential_source;
      base = src === 'Environment' ? fromEnv(e) : src === 'EcsContainer' ? await fromContainer(e) : src === 'Ec2InstanceMetadata' ? await fromImds(e) : null;
      if (!base) throw new AwsCredentialsError(`Profile "${name}": credential_source ${src} returned no credentials`);
    } else {
      throw new AwsCredentialsError(`Profile "${name}" has role_arn but no source_profile, credential_source or web_identity_token_file`);
    }
    const baseCreds = base;
    return assumeRole(e, async () => baseCreds, { roleArn: p.role_arn, externalId: nonEmpty(p.external_id), sessionName, region });
  }
  return staticFromProfile(p, name);
}

function staticFromProfile(p: Record<string, string>, name: string): AwsCredentials | null {
  const id = nonEmpty(p.aws_access_key_id);
  const secret = nonEmpty(p.aws_secret_access_key);
  if (!id || !secret) return null;
  return { accessKeyId: id, secretAccessKey: secret, sessionToken: nonEmpty(p.aws_session_token), expiresAt: null, source: `profile ${name}` };
}

// ---------------------------------------------------------------- STS without a signature

/** AssumeRoleWithWebIdentity (EKS IRSA and other OIDC tokens): the token file is re-read on every refresh. */
export async function assumeRoleWithWebIdentity(
  e: CredentialEnv,
  o: { roleArn: string; tokenFile: string; sessionName?: string; region?: string; endpointUrl?: string | null },
): Promise<AwsCredentials> {
  let token: string;
  try {
    token = (await e.readFile(o.tokenFile)).trim();
  } catch (err) {
    throw new AwsCredentialsError(`Cannot read the web identity token file ${o.tokenFile}: ${errorMessage(err)}`);
  }
  const region = o.region ?? 'us-east-1';
  const endpoint = serviceEndpoint('sts', region, o.endpointUrl ?? nonEmpty(e.env.AWS_ENDPOINT_URL_STS));
  const body = formEncode([
    ['Action', 'AssumeRoleWithWebIdentity'],
    ['Version', '2011-06-15'],
    ['RoleArn', o.roleArn],
    ['RoleSessionName', o.sessionName ?? 'opsvorn'],
    ['WebIdentityToken', token],
  ]);
  const res = await e.fetch(`${endpoint}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  const text = await readLimited(res, 1024 * 1024);
  if (!res.ok) {
    const error = findFirst(parseXml(text), 'Error');
    const code = textOf(error, 'Code') || `HTTP ${res.status}`;
    const msg = textOf(error, 'Message') ?? '';
    throw new AwsCredentialsError(`AssumeRoleWithWebIdentity for ${o.roleArn} failed: ${code}${msg ? `: ${msg}` : ''}`);
  }
  return credentialsFromXml(parseXml(text), `web identity ${o.roleArn}`);
}

export async function fromWebIdentity(e: CredentialEnv): Promise<AwsCredentials | null> {
  const tokenFile = nonEmpty(e.env.AWS_WEB_IDENTITY_TOKEN_FILE);
  const roleArn = nonEmpty(e.env.AWS_ROLE_ARN);
  if (!tokenFile || !roleArn) return null;
  return assumeRoleWithWebIdentity(e, {
    roleArn,
    tokenFile,
    sessionName: nonEmpty(e.env.AWS_ROLE_SESSION_NAME) ?? 'opsvorn',
    region: nonEmpty(e.env.AWS_REGION) ?? nonEmpty(e.env.AWS_DEFAULT_REGION) ?? 'us-east-1',
  });
}

// ---------------------------------------------------------------- ECS container credentials

const ECS_HOST = 'http://169.254.170.2';

/** Hosts allowed for an http:// full URI (the SDKs' rule): loopback and the ECS/EKS agent addresses. */
function allowedContainerUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  if (u.protocol !== 'http:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  return host === 'localhost' || /^127\./.test(host) || host === '::1' || host === '169.254.170.2' || host === '169.254.170.23' || host === 'fd00:ec2::23';
}

function parseJsonCredentials(text: string, source: string): AwsCredentials {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new AwsCredentialsError(`${source} returned something that is not JSON`);
  }
  const id = typeof j.AccessKeyId === 'string' ? j.AccessKeyId : null;
  const secret = typeof j.SecretAccessKey === 'string' ? j.SecretAccessKey : null;
  if (!id || !secret) throw new AwsCredentialsError(`${source} returned no credentials${typeof j.Message === 'string' ? `: ${j.Message}` : ''}`);
  const exp = Date.parse(String(j.Expiration ?? ''));
  return { accessKeyId: id, secretAccessKey: secret, sessionToken: typeof j.Token === 'string' ? j.Token : null, expiresAt: Number.isFinite(exp) ? exp : null, source };
}

export async function fromContainer(e: CredentialEnv): Promise<AwsCredentials | null> {
  const relative = nonEmpty(e.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI);
  const full = nonEmpty(e.env.AWS_CONTAINER_CREDENTIALS_FULL_URI);
  if (!relative && !full) return null;
  const url = relative ? `${ECS_HOST}${relative.startsWith('/') ? '' : '/'}${relative}` : full!;
  if (!relative && !allowedContainerUrl(url)) {
    throw new AwsCredentialsError(`AWS_CONTAINER_CREDENTIALS_FULL_URI must be https or a loopback/ECS agent address, not ${url}`);
  }
  const headers: Record<string, string> = {};
  const tokenFile = nonEmpty(e.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE);
  const token = tokenFile ? (await e.readFile(tokenFile)).trim() : nonEmpty(e.env.AWS_CONTAINER_AUTHORIZATION_TOKEN);
  if (token) {
    if (/[\r\n]/.test(token)) throw new AwsCredentialsError('The container authorization token contains a line break');
    headers.authorization = token;
  }
  let res: Response;
  try {
    res = await e.fetch(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(CONTAINER_TIMEOUT_MS) });
  } catch (err) {
    throw new AwsCredentialsError(`Could not reach the container credentials endpoint ${url}: ${errorMessage(err)}`);
  }
  const text = await readLimited(res, 64 * 1024);
  if (!res.ok) throw new AwsCredentialsError(`The container credentials endpoint answered HTTP ${res.status}`);
  return parseJsonCredentials(text, 'container credentials');
}

// ---------------------------------------------------------------- EC2 instance metadata (IMDSv2)

export async function fromImds(e: CredentialEnv): Promise<AwsCredentials | null> {
  if ((e.env.AWS_EC2_METADATA_DISABLED ?? '').toLowerCase() === 'true') return null;
  const base = (nonEmpty(e.env.AWS_EC2_METADATA_SERVICE_ENDPOINT) ?? 'http://169.254.169.254').replace(/\/+$/, '');
  const call = async (path: string, init: RequestInit) => {
    try {
      return await e.fetch(`${base}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(IMDS_TIMEOUT_MS) });
    } catch {
      return null;
    }
  };
  const tokenRes = await call('/latest/api/token', { method: 'PUT', headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '21600' } });
  if (!tokenRes) return null; // not on EC2
  if (!tokenRes.ok) throw new AwsCredentialsError(`EC2 instance metadata refused a session token (HTTP ${tokenRes.status}); Opsvorn only uses IMDSv2`);
  const token = (await readLimited(tokenRes, 4096)).trim();
  const headers = { 'x-aws-ec2-metadata-token': token };
  const roleRes = await call('/latest/meta-data/iam/security-credentials/', { method: 'GET', headers });
  if (!roleRes || roleRes.status === 404) throw new AwsCredentialsError('This EC2 instance has no instance profile (IAM role) attached');
  if (!roleRes.ok) throw new AwsCredentialsError(`EC2 instance metadata answered HTTP ${roleRes.status} for the instance role`);
  const role = (await readLimited(roleRes, 4096)).split('\n')[0]!.trim();
  if (!role) throw new AwsCredentialsError('This EC2 instance has no instance profile (IAM role) attached');
  const credRes = await call(`/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, { method: 'GET', headers });
  if (!credRes || !credRes.ok) throw new AwsCredentialsError(`EC2 instance metadata did not return credentials for role ${role}`);
  return parseJsonCredentials(await readLimited(credRes, 64 * 1024), `instance profile ${role}`);
}

// ---------------------------------------------------------------- chains

/** The default chain of the Opsvorn server (first source that has credentials wins). */
export async function resolveDefaultChain(e: CredentialEnv): Promise<AwsCredentials> {
  const env = fromEnv(e);
  if (env) return env;
  const profileName = nonEmpty(e.env.AWS_PROFILE);
  const profile = await fromProfile(e, profileName ?? 'default');
  if (profile) return profile;
  if (profileName) throw new AwsCredentialsError(`AWS_PROFILE is "${profileName}" but that profile is not in the shared credentials or config file`);
  const web = await fromWebIdentity(e);
  if (web) return web;
  const container = await fromContainer(e);
  if (container) return container;
  const imds = await fromImds(e);
  if (imds) return imds;
  throw new AwsCredentialsError(
    'No AWS credentials found. Enter an access key on the account, or give the Opsvorn server credentials: AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, a profile in ~/.aws/credentials, an EKS service account role (IRSA), an ECS task role or an EC2 instance profile.',
  );
}

export interface AssumeRoleOptions {
  roleArn: string;
  externalId?: string | null;
  sessionName?: string;
  region: string;
  endpointUrl?: string | null;
  durationSeconds?: number;
}

/** sts:AssumeRole signed with `base`. */
export async function assumeRole(e: CredentialEnv, base: CredentialProvider, o: AssumeRoleOptions): Promise<AwsCredentials> {
  const client = new AwsClient({ region: o.region, credentials: base, endpointUrl: o.endpointUrl ?? nonEmpty(e.env.AWS_ENDPOINT_URL_STS), fetch: e.fetch, maxAttempts: 3 });
  const params: Array<[string, string]> = [
    ['RoleArn', o.roleArn],
    ['RoleSessionName', (o.sessionName ?? 'opsvorn').replace(/[^\w+=,.@-]/g, '-').slice(0, 64)],
    ['DurationSeconds', String(o.durationSeconds ?? 3600)],
  ];
  if (o.externalId) params.push(['ExternalId', o.externalId]);
  const doc = await client.query('sts', 'AssumeRole', params);
  return credentialsFromXml(doc, `role ${o.roleArn}`);
}

const chains = new Map<string, CredentialProvider>();

/** The server's cached default chain (or one profile of its shared files). */
export function serverCredentials(profile?: string | null, e: CredentialEnv = processCredentialEnv()): CredentialProvider {
  const key = profile ? `profile:${profile}` : 'default';
  let p = chains.get(key);
  if (!p) {
    p = cachedProvider(async () => {
      if (!profile) return resolveDefaultChain(e);
      const creds = await fromProfile(e, profile);
      if (!creds) throw new AwsCredentialsError(`Profile "${profile}" is not in the Opsvorn server's shared credentials or config file`);
      return creds;
    });
    chains.set(key, p);
  }
  return p;
}

/** Forgets cached server credentials (tests, or after the environment changed). */
export function resetServerCredentials(): void {
  chains.clear();
}

/** A stable cache key for credential settings (secrets are hashed, never kept as keys). */
export function credentialCacheKey(parts: Array<string | null | undefined>): string {
  return createHash('sha256').update(parts.map((p) => p ?? '').join('\u0000')).digest('hex').slice(0, 32);
}
