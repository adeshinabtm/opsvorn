// Request signing for object storage: AWS Signature Version 4 (Amazon S3, and Google Cloud Storage
// with HMAC keys through its S3-compatible XML API) and Azure Storage Shared Key.
import { createHash, createHmac } from 'node:crypto';

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** SHA-256 of an empty body. */
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const sha256Hex = (data: string) => createHash('sha256').update(data, 'utf8').digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();

/** RFC 3986 percent-encoding, as SigV4 canonical requests require; `keepSlash` keeps path separators. */
export function awsEncode(value: string, keepSlash = false): string {
  const out = encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return keepSlash ? out.replace(/%2F/g, '/') : out;
}

/** A query string encoded the way SigV4 canonicalizes it (spaces as %20, not "+"). */
export const awsQuery = (params: Record<string, string | undefined>) =>
  Object.entries(params)
    .filter((e): e is [string, string] => e[1] !== undefined)
    .map(([k, v]) => `${awsEncode(k)}=${awsEncode(v)}`)
    .join('&');

const amzDate = (now: Date) => now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

export interface SignV4Input {
  method: string;
  url: URL;
  region: string;
  service: string;
  credentials: AwsCredentials;
  /** Extra headers to sign (lower or mixed case). */
  headers?: Record<string, string>;
  /** Hex SHA-256 of the body (default: empty body). */
  payloadHash?: string;
  now?: Date;
}

/**
 * Signs a request; returns the headers to send (without Host, which fetch derives from the URL).
 * The URL path must already be encoded the way it is sent (S3 does not normalize paths).
 */
export function signV4(input: SignV4Input): Record<string, string> {
  const stamp = amzDate(input.now ?? new Date());
  const date = stamp.slice(0, 8);
  const payloadHash = input.payloadHash ?? EMPTY_SHA256;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v;
  headers.host = input.url.host;
  headers['x-amz-content-sha256'] = payloadHash;
  headers['x-amz-date'] = stamp;
  if (input.credentials.sessionToken) headers['x-amz-security-token'] = input.credentials.sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]!.trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...input.url.searchParams]
    .map(([k, v]) => [awsEncode(k), awsEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = [input.method.toUpperCase(), input.url.pathname || '/', query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, date), input.region), input.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign, 'utf8').digest('hex');
  delete headers.host;
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

export const AZURE_STORAGE_VERSION = '2021-08-06';

/**
 * Azure Storage Shared Key authorization for a GET without a body. Returns the x-ms-* headers and
 * Authorization to send. `accountKey` is the base64 storage account key.
 */
export function signAzureSharedKey(input: { url: URL; account: string; accountKey: string; headers?: Record<string, string>; now?: Date }): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v;
  headers['x-ms-date'] = (input.now ?? new Date()).toUTCString();
  headers['x-ms-version'] = AZURE_STORAGE_VERSION;
  const msHeaders = Object.keys(headers)
    .filter((k) => k.startsWith('x-ms-'))
    .sort()
    .map((k) => `${k}:${headers[k]!.trim()}\n`)
    .join('');
  const params = new Map<string, string[]>();
  for (const [k, v] of input.url.searchParams) {
    const key = k.toLowerCase();
    params.set(key, [...(params.get(key) ?? []), v]);
  }
  const resource =
    `/${input.account}${input.url.pathname || '/'}` +
    [...params.keys()]
      .sort()
      .map((k) => `\n${k}:${params.get(k)!.sort().join(',')}`)
      .join('');
  const h = (name: string) => headers[name] ?? '';
  // VERB, Content-Encoding, -Language, -Length, -MD5, -Type, Date, If-Modified-Since, If-Match,
  // If-None-Match, If-Unmodified-Since, Range, then the canonical headers and resource.
  const toSign = [
    'GET',
    h('content-encoding'),
    h('content-language'),
    '',
    h('content-md5'),
    h('content-type'),
    '',
    h('if-modified-since'),
    h('if-match'),
    h('if-none-match'),
    h('if-unmodified-since'),
    h('range'),
    `${msHeaders}${resource}`,
  ].join('\n');
  const signature = createHmac('sha256', Buffer.from(input.accountKey, 'base64')).update(toSign, 'utf8').digest('base64');
  headers.authorization = `SharedKey ${input.account}:${signature}`;
  return headers;
}
