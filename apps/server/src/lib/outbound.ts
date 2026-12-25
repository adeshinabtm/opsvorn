// Guard for outbound requests to user-configured URLs (ticketing and chat connectors, workflow steps, RPA HTTP steps).
// Cloud metadata and link-local addresses are always refused. Private networks are allowed by default,
// for on-premises Jira or ServiceNow, and refused when OPSVORN_OUTBOUND_PRIVATE=deny unless listed in
// OPSVORN_OUTBOUND_ALLOW.
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { ipInList, isPrivateAddress, parseCidr } from '../statuspages/cidr';
import { errorMessage } from './util';

export interface OutboundPolicy {
  privateNetworks: 'allow' | 'deny';
  /** CIDRs, IP addresses and host names ("*.corp.example" matches subdomains) exempt from the private-network rule. */
  allow: string[];
  /** This is an organization's hosted worker: its customers can't change the settings above. */
  hosted?: boolean;
}

export const OUTBOUND_BLOCKED = 'EOUTBOUNDBLOCKED';

export class OutboundBlockedError extends Error {
  readonly code = OUTBOUND_BLOCKED;
  constructor(
    message: string,
    readonly hostname: string,
  ) {
    super(message);
  }
}

/** An error's message, led by its code when the message lacks it. A refusal is a sentence of its own. */
export const networkErrorText = (err: NodeJS.ErrnoException): string =>
  err.code && err.code !== OUTBOUND_BLOCKED && !err.message.includes(err.code) ? `${err.code}: ${err.message}` : err.message;

export const isOutboundBlocked = (err: unknown): boolean => !!err && typeof err === 'object' && (err as { code?: unknown }).code === OUTBOUND_BLOCKED;

const METADATA_RANGES = ['169.254.0.0/16', 'fe80::/10', 'fd00:ec2::254/128', '100.100.100.200/32', '0.0.0.0/8', '::/128', '224.0.0.0/4', '255.255.255.255/32', 'ff00::/8'];
const METADATA_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal']);

export function outboundPolicy(env: NodeJS.ProcessEnv = process.env): OutboundPolicy {
  const mode = (env.OPSVORN_OUTBOUND_PRIVATE ?? '').trim().toLowerCase();
  return {
    // A typo fails closed: only an unset value or "allow" permits private networks.
    privateNetworks: mode === '' || mode === 'allow' ? 'allow' : 'deny',
    allow: (env.OPSVORN_OUTBOUND_ALLOW ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    hosted: Boolean(env.OPSVORN_HOSTED_ORIGIN),
  };
}

const normalizeHost = (host: string) => host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

/**
 * The address itself plus any IPv4 address embedded in it: IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible
 * (::a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) forms all reach the embedded address.
 */
function candidates(ip: string): string[] {
  const out = [ip];
  if (net.isIP(ip) !== 6) return out;
  const cidr = parseCidr(ip);
  if (!cidr) return out;
  if (cidr.bytes.length === 4) return [cidr.bytes.join('.')];
  const b = cidr.bytes;
  const v4 = `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const nat64 = b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12);
  const compatible = zeros(0, 12) && !zeros(12, 15);
  if (nat64 || compatible) out.push(v4);
  return out;
}

const hostAllowed = (hostname: string, allow: string[]) =>
  allow.some((entry) => !parseCidr(entry) && (entry === hostname || (entry.startsWith('*.') && hostname.endsWith(entry.slice(1)))));

const privateRefused = (ips: string[], hostname: string, policy: OutboundPolicy) =>
  policy.privateNetworks === 'deny' && ips.some((ip) => isPrivateAddress(ip)) && !hostAllowed(hostname, policy.allow) && !ips.some((ip) => ipInList(ip, policy.allow));

const RUN_IT_THERE = 'Use a private location or the Opsvorn Agent.';

/** The same rules in words for a customer, who can't change the server's settings but can run a private location. */
function hostedReason(ips: string[], address: string, hostname: string, policy: OutboundPolicy): string | null {
  const subject = hostname === address ? `${address} is` : `${hostname} resolves to ${address},`;
  if (ips.some((ip) => ipInList(ip, METADATA_RANGES))) return `${subject} a link-local, multicast or cloud metadata address. Opsvorn doesn't connect to those.`;
  if (!privateRefused(ips, hostname, policy)) return null;
  return `${subject} a private address that Opsvorn can't reach from outside your network. ${RUN_IT_THERE}`;
}

/** Why a message wasn't delivered. Opsvorn always sends those itself, so a private location or an agent is no way around a private address. */
export const sendErrorText = (err: unknown): string => errorMessage(err).replace(RUN_IT_THERE, 'Enter an address that is reachable from the internet.');

/** Why policy refuses a connection to this address for this host name, or null when it is allowed. */
export function blockedReason(address: string, hostname: string, policy: OutboundPolicy = outboundPolicy()): string | null {
  const ips = candidates(normalizeHost(address));
  if (policy.hosted) return hostedReason(ips, address, hostname, policy);
  if (ips.some((ip) => ipInList(ip, METADATA_RANGES))) return `Refusing to connect to ${hostname}: cloud metadata, link-local and multicast addresses are blocked`;
  if (privateRefused(ips, hostname, policy)) {
    return `Refusing to connect to ${hostname} (${address}): private network addresses are blocked by OPSVORN_OUTBOUND_PRIVATE; add it to OPSVORN_OUTBOUND_ALLOW to permit it`;
  }
  return null;
}

/**
 * Throws OutboundBlockedError when the URL names a metadata host or an IP address that policy refuses.
 * Host names are checked again after DNS by outboundLookup; Node skips the lookup for IP literals.
 */
export function checkOutboundUrl(url: URL, policy: OutboundPolicy = outboundPolicy()): void {
  const host = normalizeHost(url.hostname);
  if (METADATA_HOSTS.has(host)) {
    throw new OutboundBlockedError(
      policy.hosted ? `${host} is a cloud metadata address. Opsvorn doesn't connect to those.` : `Refusing to connect to ${host}: cloud metadata endpoints are blocked`,
      host,
    );
  }
  if (!net.isIP(host)) return;
  const reason = blockedReason(host, host, policy);
  if (reason) throw new OutboundBlockedError(reason, host);
}

/**
 * A DNS lookup for http.request that fails when any resolved address is refused by policy. The connection
 * uses the addresses checked here, so DNS rebinding can't swap in an internal address afterwards.
 */
export const outboundLookup: net.LookupFunction = (hostname, options, callback) => {
  const policy = outboundPolicy();
  const host = normalizeHost(hostname);
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    for (const a of addresses) {
      const reason = blockedReason(a.address, host, policy);
      if (reason) return callback(new OutboundBlockedError(reason, host), []);
    }
    if (!addresses.length) return callback(Object.assign(new Error(`Host ${hostname} not found`), { code: 'ENOTFOUND' }), []);
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NULL_BODY = new Set([204, 205, 304]);
const MAX_REDIRECTS = 20;

function decode(res: http.IncomingMessage): Readable {
  switch ((res.headers['content-encoding'] ?? '').trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return res.pipe(zlib.createGunzip());
    case 'deflate':
      return res.pipe(zlib.createInflate());
    case 'br':
      return res.pipe(zlib.createBrotliDecompress());
    default:
      return res;
  }
}

function requestOnce(url: URL, method: string, headers: Record<string, string>, body: Buffer | undefined, signal: AbortSignal | null): Promise<Response> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new TypeError('fetch failed', { cause: new Error(`Unsupported protocol ${url.protocol}`) }));
  try {
    checkOutboundUrl(url);
  } catch (err) {
    return Promise.reject(err);
  }
  const send = body ? { ...headers, 'content-length': String(body.length) } : headers;
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, { method, headers: send, lookup: outboundLookup, agent: false, signal: signal ?? undefined }, (res) => {
      const out = new Headers();
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
      const status = res.statusCode ?? 502;
      const empty = NULL_BODY.has(status) || method === 'HEAD';
      if (empty) res.resume();
      const stream = empty ? null : (Readable.toWeb(decode(res)) as ReadableStream<Uint8Array>);
      try {
        resolve(new Response(stream, { status, statusText: res.statusMessage, headers: out }));
      } catch (err) {
        res.destroy();
        reject(new TypeError('fetch failed', { cause: err }));
      }
    });
    req.on('error', (err) => {
      if (signal?.aborted) reject(signal.reason ?? err);
      else if (isOutboundBlocked(err)) reject(err);
      else reject(new TypeError('fetch failed', { cause: err }));
    });
    req.end(body);
  });
}

/**
 * fetch() for user-configured URLs: each hop, redirects included, goes through checkOutboundUrl and
 * outboundLookup on a fresh connection (pooled sockets would skip the lookup). Refused targets reject with
 * OutboundBlockedError; other failures follow fetch semantics.
 */
export const guardedFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const mode = request.redirect;
  const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => {
    headers[k] = v;
  });
  let method = request.method;
  let body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
  let url = new URL(request.url);
  for (let hop = 0; ; hop++) {
    const res = await requestOnce(url, method, headers, body, signal);
    const location = res.headers.get('location');
    if (mode === 'manual' || !REDIRECTS.has(res.status) || !location) return res;
    await res.body?.cancel().catch(() => {});
    if (mode === 'error') throw new TypeError('fetch failed', { cause: new Error(`Unexpected redirect to ${location}`) });
    if (hop >= MAX_REDIRECTS) throw new TypeError('fetch failed', { cause: new Error('Too many redirects') });
    const next = new URL(location, url);
    if ((res.status === 303 && method !== 'GET' && method !== 'HEAD') || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      for (const h of ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location']) delete headers[h];
    }
    if (next.origin !== url.origin) {
      for (const h of ['authorization', 'cookie', 'proxy-authorization']) delete headers[h];
    }
    url = next;
  }
};
