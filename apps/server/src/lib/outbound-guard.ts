// Keeps an organization's worker off private networks.
//
// Customers choose most of the addresses a worker talks to: checks, scrape targets, databases, webhooks,
// sign-in providers, test scripts. Opsvorn's own systems share the worker's networks, so none of those may be a
// private address. Asking at every call site leaves a hole at the first one that forgets, so the guard sits
// where Node opens TCP and UDP connections. Programs with their own sockets get a checked address
// (`reachableHost`, for ping and traceroute) or a proxy that passes the guard (`browserNetwork`, for Chromium).
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { blockedReason, OutboundBlockedError } from './outbound';

type Lookup = NonNullable<net.TcpSocketConnectOpts['lookup']>;
type ConnectOptions = net.TcpSocketConnectOpts & { path?: string };

const trusted = new WeakSet<net.Socket>();
let remove: (() => void) | null = null;

export const outboundGuarded = (): boolean => remove !== null;

/** A socket for Opsvorn's own systems, such as the organization's database, which are on a private network. */
export function trustedSocket(): net.Socket {
  const socket = new net.Socket();
  trusted.add(socket);
  return socket;
}

/** The same for UDP, such as questions to this machine's DNS server. */
export const trustedDatagrams = dgram.createSocket;

/** `fetch` for Opsvorn's own systems. It never shares a connection with other requests. */
export const trustedFetch = (url: string, init: RequestInit): Promise<Response> =>
  new Promise((resolve, reject) => {
    const headers = Object.fromEntries(new Headers(init.headers));
    const connect = (options: http.ClientRequestArgs) => trustedSocket().connect({ host: options.host ?? 'localhost', port: Number(options.port) || 80 });
    http
      .request(url, { method: init.method, headers, signal: init.signal ?? undefined, createConnection: connect }, async (res) => {
        try {
          const body = Buffer.concat(await res.toArray());
          const status = res.statusCode ?? 502;
          resolve(new Response(status === 204 || status === 304 ? null : body, { status }));
        } catch (err) {
          reject(err as Error);
        }
      })
      .on('error', reject)
      .end();
  });

function refusal(address: string, hostname: string): OutboundBlockedError | null {
  const reason = blockedReason(address, hostname);
  return reason ? new OutboundBlockedError(reason, hostname) : null;
}

/** The same lookup, failing when any address it finds is refused. The connection uses the addresses checked here. */
function guarded(lookup: Lookup | undefined): Lookup {
  return (hostname, options, callback) =>
    (lookup ?? (dns.lookup as Lookup))(hostname, options, (err, address, family) => {
      const found = typeof address === 'string' ? [address] : (address ?? []).map((a) => a.address);
      const refused = err ? null : found.map((a) => refusal(a, hostname)).find((e) => e !== null);
      if (refused) callback(refused, []);
      else callback(err, address, family);
    });
}

/** Options that fail with `error` the way a failed DNS lookup does, so callers see an ordinary connection error. */
const failing = (options: ConnectOptions, error: Error): ConnectOptions => ({
  ...options,
  path: undefined,
  host: 'refused.invalid',
  port: options.port || 1,
  lookup: (_hostname, _options, callback) => process.nextTick(callback, error, []),
});

function guardedOptions(options: ConnectOptions): ConnectOptions {
  if (options.path) return failing(options, new OutboundBlockedError(`${options.path} is a file, and Opsvorn connects over the network. Enter a host name or an IP address.`, options.path));
  const host = options.host || 'localhost';
  const refused = net.isIP(host) ? refusal(host, host) : null;
  return refused ? failing(options, refused) : { ...options, lookup: guarded(options.lookup) };
}

function guardTcp(): () => void {
  const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    if (trusted.has(this)) return connect.apply(this, args);
    const [first, second] = args;
    // net.connect() hands over its arguments as one prepared array, marked so Node doesn't parse them again.
    if (Array.isArray(first)) {
      first[0] = guardedOptions(first[0] as ConnectOptions);
      return connect.apply(this, args);
    }
    const callback = args.find((a) => typeof a === 'function');
    let options: ConnectOptions;
    if (typeof first === 'object' && first) options = first as ConnectOptions;
    else if (typeof first === 'string' && !/^\d+$/.test(first)) options = { port: 0, path: first };
    else options = { port: Number(first), ...(typeof second === 'string' ? { host: second } : {}) };
    return connect.call(this, guardedOptions(options), callback);
  } as typeof net.Socket.prototype.connect;
  return () => {
    net.Socket.prototype.connect = connect as typeof net.Socket.prototype.connect;
  };
}

function guardUdp(): () => void {
  const createSocket = trustedDatagrams;
  const everyAddress = new Set(['0.0.0.0', '::']);
  dgram.createSocket = ((type: dgram.SocketType | dgram.SocketOptions, listener?: (msg: Buffer, rinfo: dgram.RemoteInfo) => void) => {
    const options = typeof type === 'string' ? { type } : type;
    const lookup = (options.lookup ?? dns.lookup) as Lookup;
    const check = guarded(lookup);
    const socket = createSocket(
      { ...options, lookup: ((hostname: string, opts, callback) => (everyAddress.has(hostname) ? lookup : check)(hostname, opts, callback)) as Lookup } as dgram.SocketOptions,
      listener,
    ) as unknown as Record<'send' | 'connect', (...args: unknown[]) => unknown>;
    // Binding asks for "every address" too. Sending there reaches this machine, so it is checked as loopback.
    for (const method of ['send', 'connect'] as const) {
      const original = socket[method];
      socket[method] = (...args) => original.apply(socket, args.map((a, i) => (i > 0 && everyAddress.has(a as string) ? '127.0.0.1' : a)));
    }
    return socket;
  }) as unknown as typeof dgram.createSocket;
  return () => {
    dgram.createSocket = createSocket;
  };
}

/** Starts refusing private addresses in this process. Returns a function that stops again. */
export function installOutboundGuard(): () => void {
  if (remove) return remove;
  const undo = [guardTcp(), guardUdp()];
  syncBuiltinESMExports();
  remove = () => {
    for (const f of undo) f();
    syncBuiltinESMExports();
    remove = null;
  };
  return remove;
}

/**
 * The address to hand to another program for this host. Under the guard that is the checked address itself,
 * so the program can't resolve the name to something else; otherwise the host as given.
 */
export async function reachableHost(host: string): Promise<string> {
  if (!remove) return host;
  const found = net.isIP(host) ? [{ address: host }] : await promisify(dns.lookup)(host, { all: true });
  for (const { address } of found) {
    const refused = refusal(address, host);
    if (refused) throw refused;
  }
  return found[0]!.address;
}

/** What a program needs from this process's environment to start, without the worker's settings and secrets. */
const PROGRAM_ENV = /^(PATH|HOME|USER|SHELL|TMPDIR|TMP|TEMP|TZ|LANG|LANGUAGE|LC_\w+|DISPLAY|XDG_\w+|FONTCONFIG_\w+|LD_LIBRARY_PATH|PLAYWRIGHT_\w+|SSL_CERT_\w+|NODE_EXTRA_CA_CERTS)$/;

/** Environment for browser processes, which load customers' pages. */
export const programEnv = (): NodeJS.ProcessEnv => (remove ? Object.fromEntries(Object.entries(process.env).filter(([name]) => PROGRAM_ENV.test(name))) : process.env);

/** The errors Chromium reports when it connects by itself. */
const CHROMIUM_ERRORS: Record<string, string> = {
  ENOTFOUND: 'net::ERR_NAME_NOT_RESOLVED',
  EAI_AGAIN: 'net::ERR_NAME_NOT_RESOLVED',
  ECONNREFUSED: 'net::ERR_CONNECTION_REFUSED',
  ECONNRESET: 'net::ERR_CONNECTION_RESET',
  ETIMEDOUT: 'net::ERR_CONNECTION_TIMED_OUT',
  EHOSTUNREACH: 'net::ERR_ADDRESS_UNREACHABLE',
  ENETUNREACH: 'net::ERR_ADDRESS_UNREACHABLE',
};
const FAILURE_TTL_MS = 60_000;

const failures = new Map<string, { error: Error & { code?: string }; at: number }>();
const targetOf = (host: string, port: number | string) => `${net.isIPv6(host) ? new URL(`http://[${host}]`).hostname : host.toLowerCase()}:${port}`;

function noteFailure(target: string, error: Error): void {
  const now = Date.now();
  for (const [key, f] of failures) if (now - f.at > FAILURE_TTL_MS) failures.delete(key);
  failures.set(target, { error, at: now });
}

/** Chromium only says that its proxy failed. Puts the actual reason in its place. */
export function explainBrowserError(text: string, address?: string): string {
  if (!text.includes('net::ERR_SOCKS_CONNECTION_')) return text;
  const found = address ?? /\b(?:https?|wss?):\/\/[^\s"'<>]+/.exec(text)?.[0] ?? '';
  const url = URL.canParse(found) ? new URL(found) : null;
  const port = url?.port || (url && /^(https|wss):$/.test(url.protocol) ? 443 : 80);
  const error = url ? failures.get(targetOf(url.hostname, port))?.error : undefined;
  if (error instanceof OutboundBlockedError) return text.replace(/(?:page\.\w+: )?net::ERR_SOCKS_CONNECTION_\w+(?: at \S+)?/, error.message);
  return text.replace(/net::ERR_SOCKS_CONNECTION_\w+/, CHROMIUM_ERRORS[error?.code ?? ''] ?? 'net::ERR_CONNECTION_FAILED');
}

/** Answers one SOCKS5 connection (RFC 1928, no authentication) and joins it to a guarded one. */
function relay(client: net.Socket): void {
  let received = Buffer.alloc(0);
  let greeted = false;
  client.on('error', () => client.destroy());
  client.on('data', function read(chunk: Buffer) {
    received = Buffer.concat([received, chunk]);
    if (!greeted) {
      if (received.length < 2 || received.length < 2 + received[1]!) return;
      if (received[0] !== 5) return void client.destroy();
      received = received.subarray(2 + received[1]!);
      greeted = true;
      client.write(Buffer.from([5, 0]));
    }
    // Version, command, reserved, address type, address, port.
    if (received.length < 5) return;
    const type = received[3]!;
    const end = 4 + (type === 1 ? 4 : type === 4 ? 16 : 1 + received[4]!);
    if (received.length < end + 2) return;
    client.off('data', read);
    client.pause();
    const name = received.subarray(type === 3 ? 5 : 4, end);
    const host = type === 3 ? name.toString('latin1') : type === 1 ? name.join('.') : Array.from({ length: 8 }, (_, i) => name.readUInt16BE(i * 2).toString(16)).join(':');
    const port = received.readUInt16BE(end);
    const early = received.subarray(end + 2);
    const answer = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
    if (received[1] !== 1) return void client.end(answer(7));

    let open = false;
    const upstream = net.connect({ host, port }, () => {
      open = true;
      client.write(answer(0));
      if (early.length) upstream.write(early);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on('error', (err) => {
      if (open) return void client.destroy();
      noteFailure(targetOf(host, port), err);
      client.end(answer(1));
    });
    upstream.on('close', () => open && client.end());
    client.on('close', () => upstream.destroy());
  });
}

let proxy: Promise<string> | null = null;

/** Launch options that send a browser's connections through the guard. Empty without it. */
export async function browserNetwork(): Promise<{ proxy?: { server: string; bypass: string }; args: string[] }> {
  if (!remove) return { args: [] };
  proxy ??= new Promise<string>((resolve, reject) => {
    const server = net.createServer(relay);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      resolve(`socks5://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  }).catch((err: unknown) => {
    proxy = null;
    throw err;
  });
  // WebRTC would otherwise open UDP connections of its own.
  return { proxy: { server: await proxy, bypass: '<-loopback>' }, args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] };
}

/** A customer's own proxy for a browser test, refused when it is on a private network. */
export async function reachableProxy<T extends { server: string; bypass?: string }>(own: T): Promise<T> {
  if (!remove) return own;
  const url = new URL(own.server.includes('://') ? own.server : `http://${own.server}`);
  const address = await reachableHost(url.hostname.replace(/^\[|\]$/g, ''));
  // An https:// proxy proves its name with a certificate, so it keeps it.
  if (url.protocol !== 'https:') url.hostname = net.isIPv6(address) ? `[${address}]` : address;
  // Hosts that skip the proxy would be reached without the guard.
  const { bypass: _bypass, ...rest } = own;
  return { ...rest, server: `${url.protocol}//${url.host}` } as T;
}
