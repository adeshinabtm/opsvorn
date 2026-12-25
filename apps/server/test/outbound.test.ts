import dns from 'node:dns';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { callJson, RemoteError } from '../src/cases/http';
import { checkOutboundUrl, guardedFetch, outboundPolicy } from '../src/lib/outbound';
import { httpRequest } from '../src/workflows/httpclient';

let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/to-metadata') return res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
    if (req.url === '/see-other') return res.writeHead(303, { location: '/echo' }).end();
    let body = '';
    req.on('data', (c: Buffer) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/echo') return res.end(JSON.stringify({ method: req.method, body }));
      if (req.url === '/gzip') return res.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync('{"zipped":true}'));
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('outbound guard', () => {
  it('refuses metadata addresses in every spelling', () => {
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://2852039166/',
      'http://[::ffff:169.254.169.254]/',
      'http://[64:ff9b::a9fe:a9fe]/',
      'http://[::169.254.169.254]/',
      'http://[fd00:ec2::254]/',
      'http://0.0.0.0:8080/',
      'http://metadata.google.internal./computeMetadata/v1/',
    ]) {
      expect(() => checkOutboundUrl(new URL(url)), url).toThrow(/Refusing to connect/);
    }
    expect(() => checkOutboundUrl(new URL('http://[::1]:8080/'))).not.toThrow();
  });

  it('refuses a host name that resolves to a metadata address', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _opts: unknown, cb: (e: null, a: dns.LookupAddress[]) => void) =>
      cb(null, [{ address: '169.254.169.254', family: 4 }])) as typeof dns.lookup);
    await expect(httpRequest({ method: 'GET', url: 'http://rebind.example/' })).rejects.toMatchObject({ code: 'invalid', message: expect.stringMatching(/metadata/) });
  });

  it('allows private networks by default and refuses them in deny mode unless allowlisted', async () => {
    await expect(callJson(`http://127.0.0.1:${port}/`)).resolves.toEqual({ ok: true });

    vi.stubEnv('OPSVORN_OUTBOUND_PRIVATE', 'deny');
    const err = await callJson(`http://127.0.0.1:${port}/`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect((err as RemoteError).message).toMatch(/OPSVORN_OUTBOUND_ALLOW/);
    await expect(httpRequest({ method: 'GET', url: `http://localhost:${port}/` })).rejects.toMatchObject({ code: 'invalid' });

    vi.stubEnv('OPSVORN_OUTBOUND_ALLOW', '127.0.0.0/8, *.corp.example');
    await expect(callJson(`http://127.0.0.1:${port}/`)).resolves.toEqual({ ok: true });
    vi.stubEnv('OPSVORN_OUTBOUND_ALLOW', 'localhost');
    await expect(httpRequest({ method: 'GET', url: `http://localhost:${port}/` })).resolves.toMatchObject({ status: 200 });
  });

  it('keeps metadata blocked even when allowlisted', () => {
    const policy = outboundPolicy({ OPSVORN_OUTBOUND_PRIVATE: 'deny', OPSVORN_OUTBOUND_ALLOW: '169.254.0.0/16' });
    expect(() => checkOutboundUrl(new URL('http://169.254.169.254/'), policy)).toThrow(/metadata/);
    expect(outboundPolicy({ OPSVORN_OUTBOUND_PRIVATE: 'block' }).privateNetworks).toBe('deny');
  });

  it('guards fetch callers on every redirect hop', async () => {
    const res = await guardedFetch(`http://127.0.0.1:${port}/echo`, { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ method: 'POST', body: '{"a":1}' });
    const redirected = await guardedFetch(`http://127.0.0.1:${port}/see-other`, { method: 'POST', body: 'x' });
    await expect(redirected.json()).resolves.toEqual({ method: 'GET', body: '' });
    await expect((await guardedFetch(`http://127.0.0.1:${port}/gzip`, { headers: { 'accept-encoding': 'gzip' } })).json()).resolves.toEqual({ zipped: true });

    await expect(guardedFetch(`http://127.0.0.1:${port}/to-metadata`)).rejects.toMatchObject({ code: 'EOUTBOUNDBLOCKED' });
    expect((await guardedFetch(`http://127.0.0.1:${port}/to-metadata`, { redirect: 'manual' })).status).toBe(302);
    vi.stubEnv('OPSVORN_OUTBOUND_PRIVATE', 'deny');
    await expect(guardedFetch(`http://localhost:${port}/`)).rejects.toMatchObject({ code: 'EOUTBOUNDBLOCKED' });
  });
});
