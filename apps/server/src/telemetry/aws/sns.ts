// Amazon SNS HTTP(S) delivery: message signature verification (SignatureVersion 1 = SHA1withRSA,
// 2 = SHA256withRSA, https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html)
// with certificates fetched only from https://sns.<region>.amazonaws.com[.cn]/….pem, and
// subscription confirmation through the SubscribeURL (same host rule). Fetches never follow
// redirects, time out and are size-limited; certificates are cached.
import { verify as cryptoVerify, X509Certificate } from 'node:crypto';
import { errorMessage } from '../../lib/util';
import { readLimited } from './client';
import { TtlLru } from './state';
import { parseXml, findFirst, textOf } from './xml';

export type SnsMessageType = 'Notification' | 'SubscriptionConfirmation' | 'UnsubscribeConfirmation';

export interface SnsMessage {
  Type: SnsMessageType;
  MessageId: string;
  TopicArn: string;
  Subject?: string | null;
  Message: string;
  Timestamp: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  SubscribeURL?: string;
  Token?: string;
  UnsubscribeURL?: string;
  MessageAttributes?: Record<string, unknown>;
}

export class SnsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SnsError';
  }
}

export type SnsFetchPurpose = 'certificate' | 'confirm';
export type SnsFetcher = (url: string, purpose: SnsFetchPurpose) => Promise<{ status: number; body: string }>;

const CERT_MAX_BYTES = 64 * 1024;
const CONFIRM_MAX_BYTES = 64 * 1024;
const SNS_HOST_RE = /^sns\.[a-z]{2}(-[a-z]+)+-\d{1,2}\.amazonaws\.com(\.cn)?$/;

const defaultFetcher: SnsFetcher = async (url, purpose) => {
  const res = await fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(purpose === 'certificate' ? 5_000 : 10_000) });
  return { status: res.status, body: await readLimited(res, purpose === 'certificate' ? CERT_MAX_BYTES : CONFIRM_MAX_BYTES) };
};

let fetcher: SnsFetcher = defaultFetcher;
const certCache = new TtlLru<Promise<X509Certificate>>(50, 24 * 3600_000);

/** Replaces the certificate/confirmation fetcher (tests); null restores the default. Clears the certificate cache. */
export function setSnsFetcher(fn: SnsFetcher | null): void {
  fetcher = fn ?? defaultFetcher;
  certCache.clear();
}

/** Is this an https URL on an SNS regional endpoint (sns.<region>.amazonaws.com or .amazonaws.com.cn)? */
export function isSnsUrl(raw: string, opts: { pem?: boolean } = {}): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  if (!SNS_HOST_RE.test(u.hostname)) return false;
  return !opts.pem || u.pathname.endsWith('.pem');
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Validates the envelope fields of a parsed SNS JSON body; returns null when it is not an SNS message. */
export function parseSnsMessage(body: unknown): SnsMessage | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const o = body as Record<string, unknown>;
  const type = str(o.Type);
  if (type !== 'Notification' && type !== 'SubscriptionConfirmation' && type !== 'UnsubscribeConfirmation') return null;
  const msg: SnsMessage = {
    Type: type,
    MessageId: str(o.MessageId) ?? '',
    TopicArn: str(o.TopicArn) ?? '',
    Subject: o.Subject === null ? null : str(o.Subject),
    Message: str(o.Message) ?? '',
    Timestamp: str(o.Timestamp) ?? '',
    SignatureVersion: str(o.SignatureVersion) ?? '',
    Signature: str(o.Signature) ?? '',
    SigningCertURL: str(o.SigningCertURL) ?? str(o.SigningCertUrl) ?? '',
    SubscribeURL: str(o.SubscribeURL) ?? str(o.SubscribeUrl),
    Token: str(o.Token),
    UnsubscribeURL: str(o.UnsubscribeURL) ?? str(o.UnsubscribeUrl),
    MessageAttributes: o.MessageAttributes && typeof o.MessageAttributes === 'object' ? (o.MessageAttributes as Record<string, unknown>) : undefined,
  };
  return msg;
}

/** The string SNS signs: "Name\nValue\n" for each field, in this order (Subject only when present). */
export function snsStringToSign(m: SnsMessage): string {
  const fields: Array<[string, string | null | undefined]> =
    m.Type === 'Notification'
      ? [
          ['Message', m.Message],
          ['MessageId', m.MessageId],
          ['Subject', m.Subject],
          ['Timestamp', m.Timestamp],
          ['TopicArn', m.TopicArn],
          ['Type', m.Type],
        ]
      : [
          ['Message', m.Message],
          ['MessageId', m.MessageId],
          ['SubscribeURL', m.SubscribeURL],
          ['Timestamp', m.Timestamp],
          ['Token', m.Token],
          ['TopicArn', m.TopicArn],
          ['Type', m.Type],
        ];
  let out = '';
  for (const [name, value] of fields) if (value !== undefined && value !== null) out += `${name}\n${value}\n`;
  return out;
}

async function certificate(url: string): Promise<X509Certificate> {
  const hit = certCache.get(url);
  if (hit) return hit;
  const p = (async () => {
    let res: { status: number; body: string };
    try {
      res = await fetcher(url, 'certificate');
    } catch (err) {
      throw new SnsError(502, `could not download the signing certificate: ${errorMessage(err)}`);
    }
    if (res.status !== 200) throw new SnsError(502, `the signing certificate URL answered HTTP ${res.status}`);
    try {
      return new X509Certificate(res.body);
    } catch {
      throw new SnsError(403, 'the signing certificate is not a valid PEM certificate');
    }
  })();
  certCache.set(url, p);
  p.catch(() => certCache.delete(url));
  return p;
}

/**
 * Verifies an SNS message signature. Throws SnsError (403 for a bad signature or certificate URL,
 * 502 when the certificate cannot be downloaded so SNS retries).
 */
export async function verifySnsMessage(m: SnsMessage, now = Date.now()): Promise<void> {
  const alg = m.SignatureVersion === '1' ? 'sha1' : m.SignatureVersion === '2' ? 'sha256' : null;
  if (!alg) throw new SnsError(403, `unsupported SignatureVersion "${m.SignatureVersion}"`);
  if (!m.Signature) throw new SnsError(403, 'the message has no Signature');
  if (!isSnsUrl(m.SigningCertURL, { pem: true })) {
    throw new SnsError(403, 'SigningCertURL must be an https://sns.<region>.amazonaws.com/….pem URL');
  }
  const cert = await certificate(m.SigningCertURL);
  if (Date.parse(cert.validFrom) > now || Date.parse(cert.validTo) < now) throw new SnsError(403, 'the signing certificate is expired or not yet valid');
  let ok = false;
  try {
    ok = cryptoVerify(alg, Buffer.from(snsStringToSign(m), 'utf8'), cert.publicKey, Buffer.from(m.Signature, 'base64'));
  } catch {
    ok = false;
  }
  if (!ok) throw new SnsError(403, 'the SNS message signature does not match');
}

/** Visits the SubscribeURL of a verified SubscriptionConfirmation; returns the subscription ARN. */
export async function confirmSnsSubscription(m: SnsMessage): Promise<string | null> {
  const url = m.SubscribeURL ?? '';
  if (!isSnsUrl(url)) throw new SnsError(403, 'SubscribeURL must be an https://sns.<region>.amazonaws.com URL');
  let res: { status: number; body: string };
  try {
    res = await fetcher(url, 'confirm');
  } catch (err) {
    throw new SnsError(502, `could not confirm the subscription: ${errorMessage(err)}`);
  }
  if (res.status !== 200) {
    const code = textOf(findFirst(parseXml(res.body), 'Code'));
    throw new SnsError(502, `confirming the subscription failed: HTTP ${res.status}${code ? ` ${code}` : ''}`);
  }
  return textOf(findFirst(parseXml(res.body), 'SubscriptionArn')) || null;
}
