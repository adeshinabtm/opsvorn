// AWS Signature Version 4 (https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html),
// written against the aws-c-auth signing test suite (test/fixtures/aws/sigv4-suite.json): header
// and query (presigned) signing, session tokens (signed, or added after signing), signed payload
// hashes (x-amz-content-sha256), UNSIGNED-PAYLOAD, and normalized or verbatim paths.
import { createHash, createHmac } from 'node:crypto';

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | null;
  /** Epoch ms after which the credentials stop working (null for long-lived keys). */
  expiresAt?: number | null;
  /** Where the credentials came from (for messages: "environment", "profile default", "role …"). */
  source?: string;
}

export interface SigV4Request {
  method: string;
  /** Path as written in the request line before encoding ("/" for every API Opsvorn calls). */
  path: string;
  /** Query string without "?"; values may be raw or percent-encoded (they are decoded, then re-encoded). */
  query?: string;
  /** Request headers including host; repeated names are kept in order. */
  headers: Array<[string, string]>;
  body?: string | Uint8Array | null;
}

export interface SigV4Options {
  region: string;
  service: string;
  credentials: AwsCredentials;
  date?: Date;
  /** "header" signs with an Authorization header; "query" presigns the URL. */
  mode?: 'header' | 'query';
  /** Presigned URL lifetime (query mode), seconds. */
  expiresIn?: number;
  /** Removes "." and ".." segments and repeated slashes (every service but S3). Default true. */
  normalizePath?: boolean;
  /** Sends and signs x-amz-content-sha256 (header mode). */
  signBody?: boolean;
  /** Signs this payload hash instead of sha256(body), e.g. "UNSIGNED-PAYLOAD". */
  payloadHash?: string;
  /** Adds the session token after signing (for services that expect it unsigned). */
  omitSessionToken?: boolean;
}

export interface SignedRequest {
  /** Headers to send (the request's, plus x-amz-date, the token and Authorization in header mode). */
  headers: Array<[string, string]>;
  /** Query string to send (with the X-Amz-* parameters in query mode). */
  query: string;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  /** Authorization header value (header mode). */
  authorization: string | null;
}

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';
const ALGORITHM = 'AWS4-HMAC-SHA256';

export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string): Buffer => createHmac('sha256', key).update(data, 'utf8').digest();

/** RFC 3986 encoding of UTF-8 bytes: only A-Z a-z 0-9 - . _ ~ stay literal; hex digits are uppercase. */
export function uriEncode(value: string): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const unreserved =
      (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x2e || byte === 0x5f || byte === 0x7e;
    out += unreserved ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function decodeComponent(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** "20150830T123600Z" */
export function amzDate(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

export function normalizePath(path: string): string {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  let result = `/${out.join('/')}`;
  if (result !== '/' && /\/(\.{0,2})$/.test(path)) result += '/';
  return result;
}

export function canonicalPath(path: string, normalize = true): string {
  const p = path || '/';
  const base = normalize ? normalizePath(p.startsWith('/') ? p : `/${p}`) : p;
  return base.split('/').map(uriEncode).join('/');
}

/** Parses "a=1&b" into decoded pairs (a key without "=" has an empty value). */
export function parseQuery(query: string | undefined): Array<[string, string]> {
  if (!query) return [];
  const out: Array<[string, string]> = [];
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    out.push(eq < 0 ? [decodeComponent(part), ''] : [decodeComponent(part.slice(0, eq)), decodeComponent(part.slice(eq + 1))]);
  }
  return out;
}

/** Encodes and sorts query parameters (by encoded name, then value). */
export function canonicalQuery(params: Array<[string, string]>): string {
  return params
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

const trimValue = (v: string): string => v.replace(/\s+/g, ' ').trim();

/** Lowercased names → values joined with "," (in request order), sorted by name. */
function canonicalHeaders(headers: Array<[string, string]>): { canonical: string; signed: string } {
  const byName = new Map<string, string[]>();
  for (const [name, value] of headers) {
    const key = name.trim().toLowerCase();
    const list = byName.get(key);
    if (list) list.push(trimValue(value));
    else byName.set(key, [trimValue(value)]);
  }
  const names = [...byName.keys()].sort();
  return { canonical: names.map((n) => `${n}:${byName.get(n)!.join(',')}\n`).join(''), signed: names.join(';') };
}

const keyCache = new Map<string, Buffer>();

export function signingKey(secret: string, date: string, region: string, service: string): Buffer {
  const cacheKey = `${sha256Hex(secret)}|${date}|${region}|${service}`;
  const hit = keyCache.get(cacheKey);
  if (hit) return hit;
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), service), 'aws4_request');
  if (keyCache.size >= 64) keyCache.delete(keyCache.keys().next().value as string);
  keyCache.set(cacheKey, key);
  return key;
}

const hasHeader = (headers: Array<[string, string]>, name: string): boolean => headers.some(([n]) => n.toLowerCase() === name);

export function signRequest(req: SigV4Request, opts: SigV4Options): SignedRequest {
  const date = opts.date ?? new Date();
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);
  const scope = `${day}/${opts.region}/${opts.service}/aws4_request`;
  const mode = opts.mode ?? 'header';
  const { credentials: creds } = opts;
  const token = creds.sessionToken || null;
  const payloadHash = opts.payloadHash ?? (req.body ? sha256Hex(req.body) : EMPTY_SHA256);
  const headers: Array<[string, string]> = req.headers.map(([k, v]) => [k, v]);
  const params = parseQuery(req.query);

  let signedNames: string;
  let canonicalHeaderBlock: string;
  if (mode === 'header') {
    if (!hasHeader(headers, 'x-amz-date')) headers.push(['X-Amz-Date', stamp]);
    if (token && !opts.omitSessionToken && !hasHeader(headers, 'x-amz-security-token')) headers.push(['X-Amz-Security-Token', token]);
    if (opts.signBody && !hasHeader(headers, 'x-amz-content-sha256')) headers.push(['x-amz-content-sha256', payloadHash]);
    ({ canonical: canonicalHeaderBlock, signed: signedNames } = canonicalHeaders(headers));
  } else {
    ({ canonical: canonicalHeaderBlock, signed: signedNames } = canonicalHeaders(headers));
    params.push(['X-Amz-Algorithm', ALGORITHM], ['X-Amz-Credential', `${creds.accessKeyId}/${scope}`], ['X-Amz-Date', stamp], ['X-Amz-Expires', String(opts.expiresIn ?? 900)]);
    if (token && !opts.omitSessionToken) params.push(['X-Amz-Security-Token', token]);
    params.push(['X-Amz-SignedHeaders', signedNames]);
  }

  const query = canonicalQuery(params);
  const canonicalRequest = [req.method.toUpperCase(), canonicalPath(req.path, opts.normalizePath ?? true), query, canonicalHeaderBlock, signedNames, payloadHash].join('\n');
  const stringToSign = [ALGORITHM, stamp, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKey(creds.secretAccessKey, day, opts.region, opts.service)).update(stringToSign, 'utf8').digest('hex');

  if (mode === 'header') {
    if (token && opts.omitSessionToken && !hasHeader(headers, 'x-amz-security-token')) headers.push(['X-Amz-Security-Token', token]);
    const authorization = `${ALGORITHM} Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedNames}, Signature=${signature}`;
    headers.push(['Authorization', authorization]);
    return { headers, query, canonicalRequest, stringToSign, signature, authorization };
  }
  let finalQuery = query;
  if (token && opts.omitSessionToken) finalQuery += `&X-Amz-Security-Token=${uriEncode(token)}`;
  finalQuery += `&X-Amz-Signature=${signature}`;
  return { headers, query: finalQuery, canonicalRequest, stringToSign, signature, authorization: null };
}
