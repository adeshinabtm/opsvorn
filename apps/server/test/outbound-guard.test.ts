import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCheck } from '../src/checks';
import { browserNetwork, explainBrowserError, installOutboundGuard, programEnv, reachableHost, reachableProxy, trustedFetch, trustedSocket } from '../src/lib/outbound-guard';
import { sendErrorText } from '../src/lib/outbound';
import { runTraceroute } from '../src/telemetry/network/traceroute';

const FRIENDLY = /^(127\.0\.0\.1 is|db\.internal resolves to 10\.0\.0\.5,) a private address that Opsvorn can't reach from outside your network\. Use a private location or the Opsvorn Agent\.$/;

const server = http.createServer((req, res) => {
  if (req.url === '/redirect') return res.writeHead(302, { location: `http://127.0.0.1:${port}/` }).end();
  res.end('private');
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = (server.address() as AddressInfo).port;
const check = (type: Parameters<typeof runCheck>[0], config: Record<string, unknown>) => runCheck(type, config, { timeoutMs: 3000 });

let uninstall: () => void;
beforeEach(() => {
  vi.stubEnv('OPSVORN_HOSTED_ORIGIN', 'https://opsvorn.com');
  vi.stubEnv('OPSVORN_OUTBOUND_PRIVATE', 'deny');
  uninstall = installOutboundGuard();
});
afterEach(() => {
  uninstall();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => void server.close());

const reason = async (work: Promise<unknown>) => {
  const err = (await work.then(
    () => new Error('was not refused'),
    (e: unknown) => e,
  )) as Error & { cause?: Error };
  return (err.cause ?? err).message;
};

describe('hosted workers', () => {
  it('refuse private addresses in checks, requests and datagrams', async () => {
    const url = `http://127.0.0.1:${port}/`;
    for (const [type, config] of [
      ['http', { url }],
      ['tcp', { host: '127.0.0.1', port }],
      ['ping', { host: '127.0.0.1' }],
      ['dns', { hostname: 'example.com', recordType: 'A', resolver: '127.0.0.1' }],
      ['dns', { hostname: 'example.com', recordType: 'A', resolver: '127.0.0.1', transport: 'tcp' }],
    ] as const) {
      const outcome = await check(type, config);
      expect(outcome.status, type).toBe('down');
      expect(outcome.message, type).toMatch(FRIENDLY);
    }
    expect(await reason(fetch(url))).toMatch(FRIENDLY);
    expect(sendErrorText(await fetch(url).catch((err: unknown) => err))).toMatch(/a private address .* Enter an address that is reachable from the internet\.$/);
    expect((await runTraceroute('127.0.0.1', { maxHops: 1 })).error).toMatch(FRIENDLY);

    const socket = dgram.createSocket('udp4');
    for (const address of ['127.0.0.1', '0.0.0.0']) {
      const sent = new Promise((resolve, reject) => socket.send('x', 9, address, (err) => (err ? reject(err) : resolve(null))));
      expect(await reason(sent), address).toMatch(/private address/);
    }
    socket.close();
    // Listening is not a connection.
    const listener = dgram.createSocket('udp4');
    await new Promise<void>((resolve, reject) => listener.once('error', reject).bind(0, '0.0.0.0', resolve));
    listener.close();
  });

  it('refuse a name with a private address, a redirect to one and local sockets', async () => {
    const real = dns.lookup;
    vi.spyOn(dns, 'lookup').mockImplementation(((host: string, opts: dns.LookupOptions, cb: (e: null, a: unknown, f?: number) => void) => {
      const answers: Record<string, string> = { 'db.internal': '10.0.0.5', 'public.example': '127.0.0.1' };
      if (!answers[host]) return real(host, opts, cb as never);
      return opts.all ? cb(null, [{ address: answers[host], family: 4 }]) : cb(null, answers[host], 4);
    }) as typeof dns.lookup);
    expect(await reason(reachableHost('db.internal'))).toMatch(FRIENDLY);
    expect((await check('http', { url: 'http://db.internal/' })).message).toMatch(FRIENDLY);

    // The first address is allowed here, so the redirect is what gets refused.
    vi.stubEnv('OPSVORN_OUTBOUND_ALLOW', 'public.example');
    expect((await check('http', { url: `http://public.example:${port}/`, followRedirects: false })).status).toBe('up');
    expect((await check('http', { url: `http://public.example:${port}/redirect`, followRedirects: true })).message).toMatch(FRIENDLY);

    const local = net.connect({ path: '/var/run/docker.sock' });
    expect(await reason(new Promise((resolve, reject) => local.on('connect', resolve).on('error', reject)))).toMatch(/Opsvorn/);
  });

  it('still reach their own systems', async () => {
    const socket = trustedSocket().connect(port, '127.0.0.1');
    await new Promise((resolve, reject) => socket.on('connect', resolve).on('error', reject));
    socket.destroy();
    const res = await trustedFetch(`http://127.0.0.1:${port}/`, { method: 'PUT', headers: { 'x-test': '1' } });
    expect([res.status, await res.text()]).toEqual([200, 'private']);
  });

  it('send browsers through a proxy with the same rules', async () => {
    const { proxy } = await browserNetwork();
    const talk = async (host: string) => {
      const socket = trustedSocket().connect(Number(new URL(proxy!.server).port), '127.0.0.1');
      const reader = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      socket.write(Buffer.from([5, 1, 0]));
      expect((await reader.next()).value).toEqual(Buffer.from([5, 0]));
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), Buffer.from(host), Buffer.from([port >> 8, port & 255])]));
      const code = (await reader.next()).value![1];
      if (code === 0) socket.write('GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n');
      const body = code === 0 ? String((await reader.next()).value) : '';
      socket.destroy();
      return { code, body };
    };
    expect(await talk('127.0.0.1')).toEqual({ code: 1, body: '' });
    expect(explainBrowserError(`page.goto: net::ERR_SOCKS_CONNECTION_FAILED at http://127.0.0.1:${port}/`)).toMatch(FRIENDLY);
    expect(explainBrowserError(`GET http://127.0.0.1:${port}/a.png — net::ERR_SOCKS_CONNECTION_FAILED`)).toMatch(/a\.png — 127\.0\.0\.1 is a private address/);

    vi.stubEnv('OPSVORN_OUTBOUND_ALLOW', 'localhost');
    const allowed = await talk('localhost');
    expect(allowed.code).toBe(0);
    expect(allowed.body).toContain('private');

    await expect(reachableProxy({ server: 'http://127.0.0.1:3128', bypass: '*' })).rejects.toThrow(FRIENDLY);
    await expect(reachableProxy({ server: 'socks5://1.1.1.1:1080', bypass: '*' })).resolves.toEqual({ server: 'socks5://1.1.1.1:1080' });
  });

  it("keep the worker's settings from browser processes", () => {
    vi.stubEnv('DATABASE_URL', 'postgres://secret');
    expect(programEnv()).not.toHaveProperty('DATABASE_URL');
    expect(programEnv().PATH).toBe(process.env.PATH);
  });
});

it('leaves other servers unrestricted', async () => {
  uninstall();
  expect((await check('http', { url: `http://127.0.0.1:${port}/` })).status).toBe('up');
  expect(await browserNetwork()).toEqual({ args: [] });
  expect(await reachableHost('db.internal')).toBe('db.internal');
});
