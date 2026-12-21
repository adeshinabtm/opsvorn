import { guardedFetch } from '../../lib/outbound';
import type { ProviderResponse, RequestSpec } from './types';

export const SEND_TIMEOUT_MS = 15_000;
const MASK = '[redacted]';

/** Secret values and the encodings they may appear in (URL-encoded, base64), longest first. */
function secretForms(secrets: string[]): string[] {
  const out = new Set<string>();
  for (const raw of secrets) {
    const v = raw.trim();
    if (v.length < 4) continue;
    out.add(v);
    out.add(encodeURIComponent(v));
    out.add(Buffer.from(v).toString('base64').replace(/=+$/, ''));
  }
  return [...out].sort((a, b) => b.length - a.length);
}

export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const v of secretForms(secrets)) if (v.length >= 4) out = out.split(v).join(MASK);
  return out;
}

/** Credentials carried in a request (Authorization values, key-like headers) so errors can redact them. */
export function requestSecrets(spec: RequestSpec): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(spec.headers)) {
    if (/^authorization$/i.test(name)) {
      out.push(value.replace(/^\S+\s+/, ''));
      const b64 = /^basic\s+(.+)$/i.exec(value)?.[1];
      if (b64) out.push(...Buffer.from(b64, 'base64').toString('utf8').split(':'));
    } else if (SECRET_HEADER.test(name)) out.push(value);
  }
  return out.filter((v) => v.length >= 4);
}

export const SECRET_HEADER = /key|token|secret|password|^authorization$/i;

const excerpt = (text: string) =>
  text
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

function networkReason(err: unknown): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return `timed out after ${SEND_TIMEOUT_MS / 1000}s`;
  return e?.cause?.code ?? e?.cause?.message ?? e?.message ?? 'network error';
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the provider';
  }
}

export interface ExecuteOptions {
  /** Values to keep out of error messages (the channel's secret fields). */
  secrets?: string[];
  check?: (res: ProviderResponse) => string | null;
  timeoutMs?: number;
}

/**
 * Performs one request. Failures read "HTTP 401 from api.vendor.com: <body excerpt>" or
 * "Could not reach host: ECONNREFUSED", never the URL path, and never a secret.
 */
export async function execute(spec: RequestSpec, opts: ExecuteOptions = {}): Promise<ProviderResponse> {
  const secrets = [...(opts.secrets ?? []), ...requestSecrets(spec)];
  const host = hostOf(spec.url);
  let url: URL;
  try {
    url = new URL(spec.url);
  } catch {
    throw new Error(`${spec.label ?? 'Request'} has an invalid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${spec.label ?? 'Request'} URL must be http(s)`);
  let res: Response;
  try {
    res = await guardedFetch(url, {
      method: spec.method,
      headers: spec.headers,
      body: spec.body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? SEND_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(redact(`Could not reach ${host}: ${networkReason(err)}`, secrets));
  }
  const text = await res.text().catch(() => '');
  // Redact before cutting the excerpt, so a secret that straddles the cut cannot leak a prefix.
  if (!res.ok) {
    const body = excerpt(redact(text, secrets));
    throw new Error(redact(`HTTP ${res.status} from ${host}${body ? `: ${body}` : ''}`, secrets));
  }
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  const out: ProviderResponse = { status: res.status, text, json };
  const problem = opts.check?.(out);
  if (problem) throw new Error(redact(`${host} rejected the message: ${redact(problem, secrets).slice(0, 200)}`, secrets));
  return out;
}

/** Reads a dotted path from a parsed JSON response. */
export function pick(json: unknown, path: string): unknown {
  let cur: unknown = json;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}
