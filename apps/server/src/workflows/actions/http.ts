// The generic HTTP request action and the HTTP connection (base URL plus authentication).
import { parseBody, statusMatches } from '../httpclient';
import type { ResolvedConnection } from '../connections';
import { errorText, send, trimSlash, type CallOptions } from './net';
import { ActionError, invalid, jsonValue, kvStrings, short, str, type ActionHandler } from './types';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'];

export function authHeaders(conn: ResolvedConnection | null): Record<string, string> {
  if (!conn) return {};
  const { config, secrets } = conn;
  switch (config.authType) {
    case 'bearer':
      return secrets.token ? { authorization: `Bearer ${secrets.token}` } : {};
    case 'basic':
      return { authorization: `Basic ${Buffer.from(`${str(config.username)}:${secrets.password ?? ''}`).toString('base64')}` };
    case 'header':
      return config.headerName && secrets.headerValue ? { [String(config.headerName).toLowerCase()]: secrets.headerValue } : {};
    default:
      return {};
  }
}

/** Absolute URLs are used as is; paths are resolved against the connection base URL. */
export function resolveUrl(conn: ResolvedConnection | null, raw: string): URL {
  const value = raw.trim();
  if (!value) throw invalid('URL is required');
  let url: URL;
  if (/^https?:\/\//i.test(value)) url = new URL(value);
  else {
    const base = str(conn?.config.baseUrl);
    if (!base) throw invalid(conn ? `"${value}" is not a full URL and the connection has no base URL` : `"${value}" is not a full URL (start with https://, or choose a connection with a base URL)`);
    try {
      url = new URL(`${trimSlash(base)}/${value.replace(/^\/+/, '')}`);
    } catch {
      throw invalid(`The connection base URL "${base}" is not valid`);
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('Only http and https URLs are supported');
  return url;
}

const request: ActionHandler = async (inputs, ac) => {
  const method = (str(inputs.method) || 'GET').toUpperCase();
  if (!METHODS.includes(method)) throw invalid(`Unsupported method "${method}"`);
  let url: URL;
  try {
    url = resolveUrl(ac.connection, str(inputs.url));
  } catch (err) {
    if (err instanceof ActionError) throw err;
    throw invalid(`"${str(inputs.url)}" is not a valid URL`);
  }
  for (const [k, v] of Object.entries(kvStrings(inputs.query))) url.searchParams.append(k, v);
  const headers: Record<string, string> = { accept: 'application/json, text/plain;q=0.9, */*;q=0.8', ...authHeaders(ac.connection) };
  for (const [k, v] of Object.entries(kvStrings(inputs.headers))) headers[k.toLowerCase()] = v;
  let body: string | undefined;
  const raw = jsonValue(inputs.body);
  if (raw !== undefined && raw !== null && raw !== '' && method !== 'GET' && method !== 'HEAD') {
    if (typeof raw === 'string') {
      body = raw;
      headers['content-type'] ??= 'text/plain; charset=utf-8';
    } else {
      body = JSON.stringify(raw);
      headers['content-type'] ??= 'application/json';
    }
  }
  const res = await send({ method, url: url.toString(), headers, body }, { signal: ac.signal, timeoutMs: ac.timeoutMs });
  const expect = str(inputs.expectStatus) || '2xx';
  const output = { status: res.status, ok: statusMatches(res.status, expect), headers: res.headers, body: parseBody(res), durationMs: res.durationMs };
  ac.log(`${method} ${url.origin}${url.pathname} → ${res.status} in ${res.durationMs} ms${res.truncated ? ' (response truncated at 1 MB)' : ''}`);
  if (!output.ok) {
    const msg = errorText(res);
    const retryable = res.status >= 500 || res.status === 429 || res.status === 408;
    throw new ActionError(`HTTP ${res.status} (expected ${expect})${msg ? `: ${short(msg, 200)}` : ''}`, retryable, output);
  }
  return output;
};

export async function testHttp(conn: ResolvedConnection, opts: CallOptions): Promise<string> {
  const base = str(conn.config.baseUrl);
  if (!base) return 'Saved. Add a base URL to test that the API is reachable.';
  const url = resolveUrl(conn, base);
  const res = await send({ method: 'GET', url: url.toString(), headers: authHeaders(conn) }, opts);
  if (res.status === 401 || res.status === 403) throw new ActionError(`${url.host} rejected the credentials (HTTP ${res.status})`, false);
  if (res.status >= 500) throw new ActionError(`${url.host} answered HTTP ${res.status}`, true);
  return `${url.host} answered HTTP ${res.status} in ${res.durationMs} ms`;
}

export const HTTP_ACTIONS: Record<string, ActionHandler> = { 'http.request': request };
