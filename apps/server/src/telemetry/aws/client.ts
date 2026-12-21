// Minimal AWS API clients for the poller: the query protocol (STS, CloudWatch, EC2: form-encoded
// POST, XML responses) and JSON 1.1 (Resource Groups Tagging API), signed with SigV4, with retries
// and backoff on throttling and errors translated into messages a human can act on.
import { awsDnsSuffix } from '../../shared/aws';
import { errorMessage } from '../../lib/util';
import { type AwsCredentials, signRequest, uriEncode } from './sigv4';
import { find, findFirst, parseXml, textOf, type XmlNode } from './xml';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type AwsServiceName = 'sts' | 'monitoring' | 'ec2' | 'tagging' | 'fis';
/** Services spoken over the query protocol (form-encoded POST, XML responses). */
export type QueryService = Exclude<AwsServiceName, 'tagging' | 'fis'>;

const API_VERSIONS: Record<QueryService, string> = { sts: '2011-06-15', monitoring: '2010-08-01', ec2: '2016-11-15' };

/** IAM action names of the API calls (the CloudWatch endpoint is "monitoring", its IAM prefix "cloudwatch"). */
const IAM_PREFIX: Record<AwsServiceName, string> = { sts: 'sts', monitoring: 'cloudwatch', ec2: 'ec2', tagging: 'tag', fis: 'fis' };

export interface AwsClientOptions {
  region: string;
  credentials: () => Promise<AwsCredentials>;
  /** Endpoint for every service (LocalStack, VPC endpoints, tests); default the regional endpoints. */
  endpointUrl?: string | null;
  fetch?: FetchLike;
  signal?: AbortSignal;
  /** Attempts for throttled/failed calls (default 4). */
  maxAttempts?: number;
  /** First backoff delay, ms (default 400). */
  baseDelayMs?: number;
  timeoutMs?: number;
}

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const THROTTLE_CODES = new Set([
  'Throttling',
  'ThrottlingException',
  'ThrottledException',
  'RequestLimitExceeded',
  'RequestThrottled',
  'RequestThrottledException',
  'TooManyRequestsException',
  'ProvisionedThroughputExceededException',
  'SlowDown',
  'LimitExceededException',
]);
const TRANSIENT_CODES = new Set(['InternalFailure', 'InternalError', 'InternalServiceError', 'ServiceUnavailable', 'ServiceUnavailableException', 'Unavailable', 'RequestTimeout', 'RequestTimeoutException']);
const AUTH_CODES = new Set(['ExpiredToken', 'ExpiredTokenException', 'RequestExpired', 'InvalidClientTokenId', 'UnrecognizedClientException', 'SignatureDoesNotMatch', 'InvalidSignatureException', 'IncompleteSignature', 'AuthFailure', 'MissingAuthenticationToken', 'InvalidAccessKeyId']);
const ACCESS_CODES = new Set(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation', 'AuthorizationError', 'UnauthorizedException']);
const SKEW_CODES = new Set(['RequestTimeTooSkewed', 'RequestExpired', 'RequestInTheFuture']);
/** STS and CloudWatch answer a skewed clock with SignatureDoesNotMatch ("Signature expired: …"). */
const SIGNATURE_CODES = new Set(['SignatureDoesNotMatch', 'InvalidSignatureException', 'AuthFailure']);
const SKEW_TOLERANCE_MS = 5 * 60_000;

export class AwsApiError extends Error {
  constructor(
    readonly service: AwsServiceName,
    readonly action: string,
    readonly status: number,
    readonly code: string,
    readonly awsMessage: string,
    readonly requestId: string | null = null,
  ) {
    super(`${service} ${action}: ${code}${awsMessage ? `: ${awsMessage}` : ''}`);
    this.name = 'AwsApiError';
  }

  get iamAction(): string {
    return `${IAM_PREFIX[this.service]}:${this.action}`;
  }

  get throttled(): boolean {
    return this.status === 429 || THROTTLE_CODES.has(this.code);
  }

  get retryable(): boolean {
    return this.throttled || TRANSIENT_CODES.has(this.code) || this.status >= 500;
  }

  get authFailure(): boolean {
    return AUTH_CODES.has(this.code);
  }

  get accessDenied(): boolean {
    return ACCESS_CODES.has(this.code) || (this.status === 403 && !this.authFailure && this.code !== 'OptInRequired');
  }
}

/** A network failure, timeout or unreadable response (no AWS error code). */
export class AwsNetworkError extends Error {
  constructor(
    readonly service: AwsServiceName,
    readonly action: string,
    readonly endpoint: string,
    message: string,
  ) {
    super(message);
    this.name = 'AwsNetworkError';
  }
}

export interface AwsErrorContext {
  /** Who the calls run as ("role arn:aws:iam::…:role/vigil", "access key AKIA…"). */
  principal?: string;
}

/** Turns an AWS failure into a sentence a person can act on. */
export function describeAwsError(err: unknown, context: AwsErrorContext = {}): string {
  const who = context.principal ? ` of ${context.principal}` : '';
  if (err instanceof AwsApiError) {
    const code = err.code;
    const aws = err.awsMessage ? ` AWS said: ${err.awsMessage.slice(0, 300)}` : '';
    if (code === 'ExpiredToken' || code === 'ExpiredTokenException' || (code === 'RequestExpired' && /token/i.test(err.awsMessage))) {
      return `The AWS credentials have expired (${code}). Replace the session token or configure a role so Opsvorn refreshes credentials itself.`;
    }
    if (SKEW_CODES.has(code) || /signature expired/i.test(err.awsMessage)) {
      return `AWS rejected the request time (${code}): the Opsvorn server clock is off. Sync it with NTP.${aws}`;
    }
    if (code === 'InvalidClientTokenId' || code === 'UnrecognizedClientException' || code === 'InvalidAccessKeyId' || code === 'AuthFailure') {
      return `AWS does not recognize the access key (${code}): check the access key id, that the key is active, and that the region is enabled for the account.${aws}`;
    }
    if (code === 'SignatureDoesNotMatch' || code === 'InvalidSignatureException' || code === 'IncompleteSignature') {
      return `The secret access key does not match the access key id (${code}). Re-enter the secret access key.`;
    }
    if (err.action === 'AssumeRole' && err.accessDenied) {
      return `Opsvorn could not assume the role (${code}): the role's trust policy must allow ${context.principal ?? "Opsvorn's AWS principal"} to call sts:AssumeRole with the external id shown in the setup, and that principal needs sts:AssumeRole on the role.${aws}`;
    }
    if (err.accessDenied) {
      return `Access denied for ${err.iamAction} (${code}). Add "${err.iamAction}" to the IAM policy${who} (the Opsvorn CloudFormation stack's polling role has it).${aws}`;
    }
    if (code === 'OptInRequired' || code === 'InvalidRegion' || code === 'UnsupportedRegion') {
      return `The region is not enabled for this AWS account (${code}). Enable it or remove it from the account's regions.${aws}`;
    }
    if (err.throttled) {
      return `AWS throttled ${err.iamAction} (${code}) even after backing off. Poll fewer namespaces or regions, use a longer period, or switch to Metric Streams.`;
    }
    return `${err.iamAction} failed: ${code} (HTTP ${err.status}).${aws}`;
  }
  if (err instanceof AwsNetworkError) return `Could not reach ${err.endpoint} for ${IAM_PREFIX[err.service]}:${err.action}: ${err.message}`;
  return errorMessage(err);
}

export function serviceEndpoint(service: AwsServiceName, region: string, override?: string | null): string {
  if (override) return override.replace(/\/+$/, '');
  return `https://${service}.${region}.${awsDnsSuffix(region)}`;
}

// ---------------------------------------------------------------- query protocol parameters

type QueryValue = string | number | boolean | Date | null | undefined | QueryValue[] | { [k: string]: QueryValue };

/**
 * Flattens nested values into query parameters: lists become "Name.member.N" (STS, CloudWatch) or
 * "Name.N" (EC2), structures "Name.Field". Null and undefined are skipped.
 */
export function flattenQuery(value: Record<string, QueryValue>, listStyle: 'member' | 'ec2' = 'member'): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (prefix: string, v: QueryValue) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) {
      v.forEach((item, i) => walk(listStyle === 'member' ? `${prefix}.member.${i + 1}` : `${prefix}.${i + 1}`, item));
    } else if (v instanceof Date) out.push([prefix, v.toISOString()]);
    else if (typeof v === 'object') {
      for (const [k, child] of Object.entries(v)) walk(prefix ? `${prefix}.${k}` : k, child);
    } else out.push([prefix, String(v)]);
  };
  walk('', value);
  return out;
}

export const formEncode = (params: Array<[string, string]>): string => params.map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join('&');

// ---------------------------------------------------------------- transport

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

/** Reads a response body with a size cap. */
export async function readLimited(res: Response, max = MAX_RESPONSE_BYTES): Promise<string> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > max) throw new Error(`response is larger than ${Math.round(max / 1048576)} MB`);
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`response is larger than ${Math.round(max / 1048576)} MB`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseXmlError(service: AwsServiceName, action: string, status: number, body: string): AwsApiError {
  const root = parseXml(body);
  const error = findFirst(root, 'Error');
  const code = textOf(error, 'Code') || (status === 403 ? 'AccessDenied' : status === 429 ? 'Throttling' : `HTTP${status}`);
  const requestId = textOf(findFirst(root, 'RequestId')) ?? textOf(findFirst(root, 'RequestID')) ?? null;
  return new AwsApiError(service, action, status, code, textOf(error, 'Message') ?? '', requestId);
}

function parseJsonError(service: AwsServiceName, action: string, status: number, body: string, headerType: string | null): AwsApiError {
  let type = headerType ?? '';
  let message = '';
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    if (!type && typeof j.__type === 'string') type = j.__type;
    message = String(j.message ?? j.Message ?? '');
  } catch {
    message = body.slice(0, 200);
  }
  // "com.amazon.coral.service#AccessDeniedException" / "AccessDeniedException:http://…"
  const code = type.split('#').pop()!.split(':')[0]!.trim() || (status === 403 ? 'AccessDenied' : `HTTP${status}`);
  return new AwsApiError(service, action, status, code, message);
}

export class AwsClient {
  private readonly fetchImpl: FetchLike;
  /** Server clock correction learned from AWS's Date header after a clock-skew error, ms. */
  private skewMs = 0;

  constructor(readonly opts: AwsClientOptions) {
    this.fetchImpl = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  get region(): string {
    return this.opts.region;
  }

  /** Calls a query-protocol action and returns the parsed XML document. */
  async query(service: QueryService, action: string, params: Array<[string, string]> = []): Promise<XmlNode> {
    const body = formEncode([['Action', action], ['Version', API_VERSIONS[service]], ...params]);
    const text = await this.send(service, action, { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' }, body, (status, b) => parseXmlError(service, action, status, b));
    return parseXml(text);
  }

  /** Calls a JSON 1.1 action (target "Prefix.Action"). */
  async json<T>(service: 'tagging', target: string, payload: unknown): Promise<T> {
    const action = target.split('.').pop()!;
    const text = await this.send(
      service,
      action,
      { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': target },
      JSON.stringify(payload),
      (status, b, h) => parseJsonError(service, action, status, b, h.get('x-amzn-errortype')),
    );
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      throw new AwsNetworkError(service, action, serviceEndpoint(service, this.region, this.opts.endpointUrl), 'the response is not JSON');
    }
  }

  /** Calls a REST-JSON action (FIS): `path` is relative to the service endpoint, e.g. "/experiments/EXP1". */
  async rest<T>(service: 'fis', action: string, method: 'GET' | 'POST' | 'DELETE', path: string, payload?: unknown): Promise<T> {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const text = await this.send(
      service,
      action,
      body ? { 'content-type': 'application/json' } : {},
      body,
      (status, b, h) => parseJsonError(service, action, status, b, h.get('x-amzn-errortype')),
      { method, path },
    );
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      throw new AwsNetworkError(service, action, serviceEndpoint(service, this.region, this.opts.endpointUrl), 'the response is not JSON');
    }
  }

  private async send(
    service: AwsServiceName,
    action: string,
    contentHeaders: Record<string, string>,
    body: string,
    parseError: (status: number, body: string, headers: Headers) => AwsApiError,
    req: { method?: 'GET' | 'POST' | 'DELETE'; path?: string } = {},
  ): Promise<string> {
    const endpoint = serviceEndpoint(service, this.region, this.opts.endpointUrl);
    const url = new URL(endpoint);
    const maxAttempts = Math.max(1, this.opts.maxAttempts ?? 4);
    const base = this.opts.baseDelayMs ?? 400;
    let skewRetried = false;
    for (let attempt = 1; ; attempt++) {
      const creds = await this.opts.credentials();
      const method = req.method ?? 'POST';
      const path = req.path ? `${url.pathname.replace(/\/+$/, '')}${req.path}` : url.pathname || '/';
      const headers: Array<[string, string]> = [['host', url.host], ...Object.entries(contentHeaders)];
      const signed = signRequest(
        { method, path, headers, body },
        { region: this.region, service, credentials: creds, date: new Date(Date.now() + this.skewMs) },
      );
      const signal = AbortSignal.any([...(this.opts.signal ? [this.opts.signal] : []), AbortSignal.timeout(this.opts.timeoutMs ?? 20_000)]);
      let res: Response;
      let text: string;
      try {
        res = await this.fetchImpl(`${url.origin}${path}`, { method, headers: signed.headers.filter(([k]) => k.toLowerCase() !== 'host'), body: method === 'GET' ? undefined : body, signal, redirect: 'error' });
        text = await readLimited(res);
      } catch (err) {
        if (this.opts.signal?.aborted) throw this.opts.signal.reason ?? err;
        const cause = (err as { cause?: { code?: string; message?: string } }).cause;
        const msg = (err as Error).name === 'TimeoutError' ? 'timed out' : cause?.code ?? cause?.message ?? errorMessage(err);
        if (attempt < maxAttempts) {
          await sleep(backoff(attempt, base), this.opts.signal);
          continue;
        }
        throw new AwsNetworkError(service, action, endpoint, msg);
      }
      if (res.ok) return text;
      const error = parseError(res.status, text, res.headers);
      if (!skewRetried && (SKEW_CODES.has(error.code) || SIGNATURE_CODES.has(error.code))) {
        // Like the AWS SDKs: correct the clock from AWS's Date header and retry once.
        const offset = Date.parse(res.headers.get('date') ?? '') - Date.now();
        if (Number.isFinite(offset) && (SKEW_CODES.has(error.code) || Math.abs(offset - this.skewMs) >= SKEW_TOLERANCE_MS)) {
          this.skewMs = offset;
          skewRetried = true;
          continue;
        }
      }
      if (error.retryable && attempt < maxAttempts) {
        await sleep(backoff(attempt, base, error.throttled), this.opts.signal);
        continue;
      }
      throw error;
    }
  }
}

/** Exponential backoff with full jitter (throttling waits longer). */
function backoff(attempt: number, base: number, throttled = false): number {
  const cap = throttled ? 20_000 : 5_000;
  const ceiling = Math.min(cap, base * 2 ** (attempt - 1) * (throttled ? 2 : 1));
  return Math.round(ceiling / 2 + (Math.random() * ceiling) / 2);
}

// ---------------------------------------------------------------- STS

export interface CallerIdentity {
  account: string;
  arn: string;
  userId: string;
}

export async function getCallerIdentity(client: AwsClient): Promise<CallerIdentity> {
  const doc = await client.query('sts', 'GetCallerIdentity');
  const r = find(doc, 'GetCallerIdentityResponse/GetCallerIdentityResult');
  return { account: textOf(r, 'Account') ?? '', arn: textOf(r, 'Arn') ?? '', userId: textOf(r, 'UserId') ?? '' };
}

/** Reads <Credentials> from an AssumeRole / AssumeRoleWithWebIdentity result. */
export function credentialsFromXml(doc: XmlNode, source: string): AwsCredentials {
  const c = findFirst(doc, 'Credentials');
  const accessKeyId = textOf(c, 'AccessKeyId');
  const secretAccessKey = textOf(c, 'SecretAccessKey');
  if (!accessKeyId || !secretAccessKey) throw new Error('STS returned no credentials');
  const exp = Date.parse(textOf(c, 'Expiration') ?? '');
  return { accessKeyId, secretAccessKey, sessionToken: textOf(c, 'SessionToken') || null, expiresAt: Number.isFinite(exp) ? exp : null, source };
}
