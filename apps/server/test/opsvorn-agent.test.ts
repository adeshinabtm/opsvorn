import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdtemp, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';

async function listen(server: net.Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  return address.port;
}

it('ships new lines with cloud tags, retries a refused batch and relays only supported signals to its workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'opsvorn-agent-'));
  const log = join(dir, 'app.log');
  const key = `vgi_${randomBytes(18).toString('hex')}`;
  const uploads: Array<{ path: string; authorized: boolean; body: Buffer }> = [];
  const receiver = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk) => parts.push(chunk));
    req.on('end', () => {
      uploads.push({ path: req.url!, authorized: req.headers.authorization === `Bearer ${key}`, body: Buffer.concat(parts) });
      const first = req.url === '/api/v2/logs' && uploads.filter((u) => u.path === req.url).length === 1;
      const accepted = req.url === '/api/v1/agent/metrics' ? JSON.parse(Buffer.concat(parts).toString()).samples.length : 1;
      res.writeHead(first ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted, rejected: 0 }));
    });
  });
  const port = await listen(receiver);
  const reservation = net.createServer();
  const localPort = await listen(reservation);
  await new Promise<void>((done) => reservation.close(() => done()));
  await writeFile(log, 'old line before installation\n');
  const proc = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/agent/main.ts', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      PATH: process.env.PATH, OPSVORN_INGEST_KEY: key, OPSVORN_URL: `http://127.0.0.1:${port}`, OPSVORN_OTLP_PORT: String(localPort),
      OPSVORN_LOG_FILES: JSON.stringify([log]), OPSVORN_STATE_DIR: dir, OPSVORN_HOSTNAME: 'fixture', OPSVORN_CLOUD_PROVIDER: 'gcp', OPSVORN_SERVICE: 'checkout',
    },
  });
  const local = `http://127.0.0.1:${localPort}`;
  const batches = () => uploads.filter((u) => u.path === '/api/v2/logs');
  try {
    await vi.waitFor(async () => {
      expect((await readdir(dir)).some((f) => f.endsWith('.json'))).toBe(true);
      expect((await fetch(`${local}/healthz`)).status).toBe(200);
    }, { timeout: 15_000, interval: 100 });
    const metrics = JSON.parse(uploads.find((u) => u.path === '/api/v1/agent/metrics')!.body.toString());
    expect(metrics.host).toMatchObject({ name: 'fixture', tags: { service: 'checkout', cloud_provider: 'gcp' } });
    expect(metrics.samples.some((m: { name: string }) => m.name === 'system.mem.total')).toBe(true);
    await appendFile(log, '{"message":"declined","level":"error"}\nunfinished');
    const proto = Buffer.from([10, 0]);
    const spans = await fetch(`${local}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/x-protobuf' }, body: proto });
    expect(spans.ok).toBe(true);
    expect(uploads.find((u) => u.path === '/v1/traces')!.body).toEqual(proto);
    expect((await fetch(`${local}/v1/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"release"}' })).ok).toBe(true);
    expect(JSON.parse(uploads.find((u) => u.path === '/api/v1/events')!.body.toString())).toMatchObject({ service: 'checkout', title: 'release', source: 'opsvorn-agent' });
    expect((await fetch(`${local}/unknown`, { method: 'POST' })).status).toBe(404);
    await vi.waitFor(() => expect(batches().length).toBe(2), { timeout: 10_000, interval: 100 });
    expect(batches()[0]!.body).toEqual(batches()[1]!.body);
    expect(JSON.parse(batches()[1]!.body.toString())).toMatchObject([{ message: 'declined', status: 'error', ddtags: expect.stringContaining('cloud_provider:gcp') }]);
    await appendFile(log, ' line\n');
    await vi.waitFor(() => expect(batches().length).toBe(3), { timeout: 8000, interval: 100 });
    expect(JSON.parse(batches()[2]!.body.toString())).toMatchObject([{ message: 'unfinished line' }]);
    expect(uploads.every((u) => u.authorized)).toBe(true);
  } finally {
    if (proc.exitCode === null && !proc.signalCode) {
      const closed = once(proc, 'exit');
      proc.kill('SIGTERM');
      await closed;
    }
    receiver.closeAllConnections();
    receiver.close();
    for (const file of await readdir(dir)) await unlink(join(dir, file));
    await rmdir(dir);
  }
}, 40_000);
