// The real cloud API transports posture scanning reads through: SigV4-signed calls for AWS with the
// AWS poller's credentials (the account's access key, a profile or the server's chain, and its role),
// and bearer-token calls for Google Cloud and Azure with the pollers' token sources (read-only scopes).
// Bound at startup by bindPostureCloudTransports(); tests inject `fetch`.
import type { Ctx } from '../../engine/context';
import { awsDnsSuffix } from '../../shared/aws';
import { readLimited } from '../../telemetry/aws/client';
import { parseAwsConfig } from '../../telemetry/aws/config';
import { accountCredentials } from '../../telemetry/aws/session';
import { signRequest } from '../../telemetry/aws/sigv4';
import { ARM_SCOPE, AzureTokenSource, azureCredentialsFingerprint } from '../../telemetry/azure/auth';
import { azureConfigSchema } from '../../telemetry/azure/module';
import type { OpenCloudAccount } from '../../telemetry/cloud/registry';
import { GcpTokenSource, gcpCredentialsFingerprint } from '../../telemetry/gcp/auth';
import { CloudHttp, joinUrl } from '../../telemetry/gcp/http';
import { gcpConfigSchema } from '../../telemetry/gcp/module';
import { type AwsRequest, type AwsTransport, CloudApiError, type CloudResponse, type HttpTransport, type PostureCloudApi, postureCloudApiBound, setPostureCloudApiFactory } from './cloudapi';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface TransportDeps {
  fetch?: FetchLike;
  /** First retry delay, ms (default 500; tests use 1). */
  baseDelayMs?: number;
}

export const GCP_POSTURE_SCOPES = ['https://www.googleapis.com/auth/cloud-platform.read-only'];

const MAX_ATTEMPTS = 4;
const TIMEOUT_MS = 30_000;
const MAX_BODY = 32 * 1024 * 1024;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const AWS_THROTTLE = /<Code>(Throttling|ThrottlingException|RequestLimitExceeded|SlowDown|RequestThrottled|TooManyRequestsException)<\/Code>|"__type"\s*:\s*"[^"]*(Throttling|TooManyRequests)/;
const ARM_HOSTS = new Set(['management.azure.com', 'management.usgovcloudapi.net', 'management.chinacloudapi.cn']);

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

const backoff = (attempt: number, base: number) => {
  const ceiling = Math.min(10_000, base * 2 ** attempt);
  return Math.round(ceiling / 2 + (Math.random() * ceiling) / 2);
};

/** One HTTP exchange with retries on network errors, throttling and 5xx; error statuses are returned, not thrown. */
async function exchange(
  what: string,
  build: () => Promise<{ url: string; init: RequestInit }>,
  deps: TransportDeps,
  signal: AbortSignal | undefined,
  retryable: (res: CloudResponse) => boolean = (r) => RETRY_STATUS.has(r.status),
): Promise<CloudResponse> {
  const fetchImpl = deps.fetch ?? ((u, i) => fetch(u, i));
  const base = deps.baseDelayMs ?? 500;
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const { url, init } = await build();
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(TIMEOUT_MS)]) });
      text = await readLimited(res, MAX_BODY);
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      const cause = (err as { cause?: { message?: string; code?: string } }).cause;
      const message = (err as Error).name === 'TimeoutError' ? 'timed out' : (cause?.code ?? cause?.message ?? (err as Error).message);
      if (/redirect/i.test(String(cause?.message ?? ''))) throw new CloudApiError(`${what}: the endpoint redirected (wrong region or endpoint)`, 301, 'PermanentRedirect');
      if (attempt + 1 < MAX_ATTEMPTS) {
        await sleep(backoff(attempt, base), signal);
        continue;
      }
      throw new CloudApiError(`${what}: ${message}`, 0, 'network');
    }
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    const out: CloudResponse = { status: res.status, headers, text };
    if (attempt + 1 < MAX_ATTEMPTS && retryable(out)) {
      const after = Number(headers['retry-after']);
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 20_000) : backoff(attempt, base), signal);
      continue;
    }
    return out;
  }
}

// ------------------------------------------------------------------------------------------- AWS

const partitionOf = (region: string): 'aws' | 'aws-cn' | 'aws-us-gov' => (region.startsWith('cn-') ? 'aws-cn' : region.startsWith('us-gov-') ? 'aws-us-gov' : 'aws');

/** Endpoint host and signing name/region of a call (the collectors pass the API's service name). */
export function awsEndpoint(
  service: string,
  region: string,
  opts: { homeRegion: string; accountId?: string | null },
): { host: string; signingName: string; signingRegion: string; s3: boolean } {
  const home = partitionOf(opts.homeRegion);
  if (service === 'iam') {
    if (home === 'aws-cn') return { host: 'iam.cn-north-1.amazonaws.com.cn', signingName: 'iam', signingRegion: 'cn-north-1', s3: false };
    if (home === 'aws-us-gov') return { host: 'iam.us-gov.amazonaws.com', signingName: 'iam', signingRegion: 'us-gov-west-1', s3: false };
    return { host: 'iam.amazonaws.com', signingName: 'iam', signingRegion: 'us-east-1', s3: false };
  }
  // The collectors address global calls (IAM, ListBuckets) to us-east-1; keep other partitions home.
  const r = region === 'us-east-1' && home !== 'aws' ? opts.homeRegion : region;
  if (!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(r)) throw new CloudApiError(`invalid AWS region "${r}"`, 400, 'InvalidRegion');
  if (service === 's3-control') {
    if (!opts.accountId || !/^\d{12}$/.test(opts.accountId)) throw new CloudApiError('s3-control: the account id is unknown', 400, 'MissingAccountId');
    return { host: `${opts.accountId}.s3-control.${r}.${awsDnsSuffix(r)}`, signingName: 's3', signingRegion: r, s3: true };
  }
  if (!/^[a-z0-9-]+$/.test(service)) throw new CloudApiError(`invalid AWS service "${service}"`, 400, 'InvalidService');
  return { host: `${service}.${r}.${awsDnsSuffix(r)}`, signingName: service, signingRegion: r, s3: service === 's3' };
}

export function awsPostureTransport(ctx: Ctx, account: OpenCloudAccount, deps: TransportDeps = {}): AwsTransport {
  const config = parseAwsConfig(account.config);
  const creds = accountCredentials(ctx, account, config, { fetch: deps.fetch });
  const homeRegion = config.regions[0] ?? 'us-east-1';
  const override = config.endpointUrl ? new URL(config.endpointUrl) : null;
  return {
    async call(service: string, region: string, req: AwsRequest, signal?: AbortSignal): Promise<CloudResponse> {
      const accountId = req.headers?.['x-amz-account-id'] ?? account.externalId;
      const ep = awsEndpoint(service, region, { homeRegion, accountId });
      const origin = override ? override.origin : `https://${ep.host}`;
      const basePath = override ? override.pathname.replace(/\/+$/, '') : '';
      const method = req.method ?? 'GET';
      const path = `${basePath}${req.path ?? '/'}`;
      const query = req.query ? new URLSearchParams(req.query).toString() : '';
      const body = req.body ?? '';
      return exchange(
        `${service} ${method} ${req.path ?? '/'}`,
        async () => {
          const signed = signRequest(
            { method, path, query, headers: [['host', new URL(origin).host], ...Object.entries(req.headers ?? {})], body },
            { region: ep.signingRegion, service: ep.signingName, credentials: await creds.provider(), normalizePath: !ep.s3, signBody: ep.s3 },
          );
          return {
            url: `${origin}${path}${signed.query ? `?${signed.query}` : ''}`,
            init: { method, headers: signed.headers.filter(([k]) => k.toLowerCase() !== 'host'), body: method === 'GET' || method === 'HEAD' ? undefined : body },
          };
        },
        deps,
        signal,
        (r) => RETRY_STATUS.has(r.status) || (r.status === 400 && AWS_THROTTLE.test(r.text)),
      );
    },
  };
}

// ------------------------------------------------------------------------------- Google / Azure

/** Bearer-token transport that only talks to the provider's API hosts (or the account's endpoint override). */
function bearerTransport(
  what: 'gcp' | 'azure',
  token: (signal: AbortSignal) => Promise<string>,
  invalidate: () => void,
  allowed: (host: string) => boolean,
  endpointUrl: string | undefined,
  deps: TransportDeps,
): HttpTransport {
  return {
    async fetch(url, init, signal) {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        throw new CloudApiError(`${what}: invalid URL`, 400, 'InvalidUrl');
      }
      const overridden = endpointUrl && (allowed(target.hostname) || target.origin === new URL(endpointUrl).origin);
      if (!overridden && (target.protocol !== 'https:' || !allowed(target.hostname))) {
        throw new CloudApiError(`${what}: refusing to send credentials to ${target.host}`, 400, 'ForbiddenHost');
      }
      const finalUrl = overridden && target.origin !== new URL(endpointUrl!).origin ? joinUrl(endpointUrl!, `${target.pathname}${target.search}`) : target.toString();
      const sig = signal ?? new AbortController().signal;
      let refreshed = false;
      for (;;) {
        const bearer = await token(sig);
        const res = await exchange(
          `${target.host}${target.pathname}`,
          async () => ({
            url: finalUrl,
            init: {
              method: init?.method ?? 'GET',
              headers: { authorization: `Bearer ${bearer}`, accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(overridden ? { 'x-vigil-api-host': target.host } : {}) },
              body: init?.body,
            },
          }),
          deps,
          signal,
        );
        if (res.status === 401 && !refreshed) {
          refreshed = true;
          invalidate();
          continue;
        }
        return res;
      }
    },
  };
}

const MAX_SOURCES = 500;
const gcpSources = new Map<string, GcpTokenSource>();
const azureSources = new Map<string, AzureTokenSource>();

function cached<T extends { fingerprint: string }>(map: Map<string, T>, id: string, fingerprint: string, create: () => T): T {
  const hit = map.get(id);
  if (hit && hit.fingerprint === fingerprint) return hit;
  const made = create();
  map.delete(id);
  map.set(id, made);
  while (map.size > MAX_SOURCES) map.delete(map.keys().next().value as string);
  return made;
}

export function gcpPostureTransport(account: OpenCloudAccount, deps: TransportDeps = {}): HttpTransport {
  const config = gcpConfigSchema.parse(account.config ?? {});
  const spec = {
    auth: config.auth,
    key: config.auth === 'service_account_key' ? account.secrets.serviceAccountKey : undefined,
    impersonate: config.impersonate,
    endpointUrl: config.endpointUrl,
    scopes: GCP_POSTURE_SCOPES,
  };
  const tokens = cached(gcpSources, account.id, gcpCredentialsFingerprint(spec), () => new GcpTokenSource(spec, new CloudHttp({ ratePerMinute: 600, maxRetries: 2, fetch: deps.fetch })));
  return bearerTransport('gcp', (s) => tokens.token(s), () => tokens.invalidate(), (h) => h.endsWith('.googleapis.com'), config.endpointUrl, deps);
}

export function azurePostureTransport(account: OpenCloudAccount, deps: TransportDeps = {}): HttpTransport {
  const config = azureConfigSchema.parse(account.config ?? {});
  const spec = { auth: config.auth, tenantId: config.tenantId, clientId: config.clientId, clientSecret: account.secrets.clientSecret, endpointUrl: config.endpointUrl };
  const tokens = cached(azureSources, account.id, azureCredentialsFingerprint(spec), () => new AzureTokenSource(spec, new CloudHttp({ ratePerMinute: 600, maxRetries: 2, fetch: deps.fetch })));
  return bearerTransport('azure', (s) => tokens.token(ARM_SCOPE, s), () => tokens.invalidate(), (h) => ARM_HOSTS.has(h), config.endpointUrl, deps);
}

/** The factory for real accounts: one transport for the account's provider. */
export function postureCloudApiFor(ctx: Ctx, account: OpenCloudAccount, deps: TransportDeps = {}): PostureCloudApi | null {
  switch (account.provider) {
    case 'aws':
      return { aws: awsPostureTransport(ctx, account, deps) };
    case 'gcp':
      return { gcp: gcpPostureTransport(account, deps) };
    case 'azure':
      return { azure: azurePostureTransport(account, deps) };
    default:
      return null;
  }
}

/** Binds the real transports unless something (a test, the demo) bound its own. */
export function bindPostureCloudTransports(): void {
  if (!postureCloudApiBound()) setPostureCloudApiFactory((ctx, account) => postureCloudApiFor(ctx, account));
}

/** Forgets cached token sources (tests). */
export function resetPostureTransports(): void {
  gcpSources.clear();
  azureSources.clear();
}
