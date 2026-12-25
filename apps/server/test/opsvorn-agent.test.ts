import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { followJournal, type JournalEntry, LogFiles } from '../src/agent/logs';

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
      PATH: process.env.PATH, OPSVORN_INGEST_KEY: key, OPSVORN_URL: `http://127.0.0.1:${port}`, OPSVORN_OTLP_PORT: String(localPort), OPSVORN_STATSD_PORT: '0', OPSVORN_GRPC_PORT: '0', OPSVORN_TRACING_PORT: '0',
      OPSVORN_LOG_FILES: `${log}, till:ruby=${join(dir, 'later.log')}`, OPSVORN_TAGS: 'role:web,team:payments,env:ignored', OPSVORN_STATE_DIR: dir, OPSVORN_HOSTNAME: 'fixture', OPSVORN_CLOUD_PROVIDER: 'gcp', OPSVORN_SERVICE: 'checkout',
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
    expect(metrics.host).toMatchObject({ name: 'fixture', tags: { service: 'checkout', cloud_provider: 'gcp', role: 'web', team: 'payments', env: 'production' } });
    expect(metrics.samples.some((m: { name: string }) => m.name === 'system.mem.total')).toBe(true);
    await appendFile(log, 'GET /error 200\nERROR declined\nunfinished');
    const proto = Buffer.from([10, 0]);
    const spans = await fetch(`${local}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/x-protobuf' }, body: proto });
    expect(spans.ok).toBe(true);
    expect(uploads.find((u) => u.path === '/v1/traces')!.body).toEqual(proto);
    expect((await fetch(`${local}/v1/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"release"}' })).ok).toBe(true);
    expect(JSON.parse(uploads.find((u) => u.path === '/api/v1/events')!.body.toString())).toMatchObject({ service: 'checkout', title: 'release', source: 'opsvorn-agent' });
    expect((await fetch(`${local}/unknown`, { method: 'POST' })).status).toBe(404);
    await vi.waitFor(() => expect(batches().length).toBe(2), { timeout: 10_000, interval: 100 });
    expect(batches()[0]!.body).toEqual(batches()[1]!.body);
    const [visit, declined] = JSON.parse(batches()[1]!.body.toString());
    expect(visit).toEqual({ message: 'GET /error 200', hostname: 'fixture', ddsource: 'opsvorn-agent', ddtags: expect.stringContaining('service:checkout') });
    expect(declined).toMatchObject({ message: 'ERROR declined', status: 'ERROR', ddtags: expect.stringContaining('cloud_provider:gcp') });
    await appendFile(log, ' line\n');
    await vi.waitFor(() => expect(batches().length).toBe(3), { timeout: 8000, interval: 100 });
    expect(JSON.parse(batches()[2]!.body.toString())).toMatchObject([{ message: 'unfinished line' }]);
    await writeFile(join(dir, 'later.log'), 'first line of a new file\n');
    await vi.waitFor(() => expect(batches().length).toBe(4), { timeout: 8000, interval: 100 });
    expect(JSON.parse(batches()[3]!.body.toString())).toMatchObject([{ message: 'first line of a new file', ddsource: 'ruby', ddtags: expect.stringContaining('service:till') }]);
    expect(uploads.every((u) => u.authorized)).toBe(true);
  } finally {
    if (proc.exitCode === null && !proc.signalCode) {
      const closed = once(proc, 'exit');
      proc.kill('SIGTERM');
      await closed;
    }
    receiver.closeAllConnections();
    receiver.close();
    await rm(dir, { recursive: true });
  }
}, 40_000);

describe('log files', () => {
  let dir = '';
  const sent: string[] = [];
  const start = async (...names: string[]) => {
    dir ||= await mkdtemp(join(tmpdir(), 'opsvorn-logs-'));
    sent.length = 0;
    const said: string[] = [];
    const files = new LogFiles(names.map((n) => join(dir, n)), join(dir, 'state.json'), 'https://acme.test', async (lines) => { sent.push(...lines); }, (line) => said.push(line), String);
    await files.round();
    return Object.assign(files, { said });
  };
  const write = (name: string, text: string) => appendFile(join(dir, name), text);
  afterEach(async () => {
    await rm(dir, { recursive: true });
    dir = '';
  });

  it('loses nothing when a file is rotated, also while the agent is not running', async () => {
    let files = await start('app.log');
    await write('app.log', 'one\n');
    await files.round();
    await write('app.log', 'two\n');
    await rename(join(dir, 'app.log'), join(dir, 'app.log.1'));
    await write('app.log.1', 'three\n');
    await write('app.log', 'four\n');
    await files.round();
    await write('app.log.1', 'five, written to the old file\n');
    await files.round();
    expect(sent.sort()).toEqual(['five, written to the old file', 'four', 'one', 'three', 'two']);

    await write('app.log', 'six\n');
    await rename(join(dir, 'app.log'), join(dir, 'app.log.2'));
    await write('app.log', 'seven\n');
    files = await start('app.log');
    expect(sent.sort()).toEqual(['seven', 'six']);
    await writeFile(join(dir, 'app.log'), 'cut\n');
    await files.round();
    expect(sent.at(-1)).toBe('cut');
  });

  it('keeps up with bursts, shortens endless lines and keeps stack traces together', async () => {
    const files = await start('app.log');
    await write('app.log', `${Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n')}\n`);
    await files.round();
    expect(sent).toHaveLength(5000);
    sent.length = 0;
    const java = 'java.lang.Error: boom\n\tat A.b(A.java:1)\nCaused by: java.io.IOException\n\tat C.d(C.java:2)';
    const python = 'Traceback (most recent call last):\n  File "a.py", line 1\nValueError: boom';
    await write('app.log', `${'x'.repeat(700_000)}\n${java}\nnext\n${python}\nlast\n`);
    await files.round();
    expect(sent.map((line) => (line.length > 200 ? line.length : line))).toEqual([65_536, java, 'next', python, 'last']);
  });

  it.skipIf(process.getuid?.() === 0)('starts at the end of a file that it was not allowed to read before', async () => {
    let files = await start('*.log');
    await write('app.log', 'secret\n');
    await chmod(join(dir, 'app.log'), 0);
    await files.round();
    expect(files.said).toEqual([expect.stringContaining('EACCES')]);
    files = await start('*.log');
    await chmod(join(dir, 'app.log'), 0o600);
    await files.round();
    await write('app.log', 'open\n');
    await files.round();
    expect(sent).toEqual(['open']);
  });

  it('finds the files that match a pattern, and later ones from their first line', async () => {
    dir = await mkdtemp(join(tmpdir(), 'opsvorn-logs-'));
    await mkdir(join(dir, 'shop'));
    await write('shop/web.log', 'old\n');
    await write('shop/web.log.gz', 'packed\n');
    const files = await start('*/*.log*', 'missing.log');
    await mkdir(join(dir, 'pay'));
    await write('pay/api.log', 'first\n');
    await write('shop/web.log', 'new\n');
    await files.round();
    expect(sent.sort()).toEqual(['first', 'new']);
    expect(files.said).toEqual([expect.stringContaining('missing.log does not exist yet')]);
  });
});

it('follows the systemd journal and goes on where it stopped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'opsvorn-journal-'));
  const entry = (n: number, more: object) => JSON.stringify({ __CURSOR: `c${n}`, __REALTIME_TIMESTAMP: '1700000000123456', PRIORITY: '6', _SYSTEMD_UNIT: 'nginx.service', ...more });
  const print = [entry(1, { MESSAGE: 'ready' }), entry(2, { MESSAGE: [104, 105], PRIORITY: '3' }), entry(3, { MESSAGE: 'listening', PRIORITY: '3', CONTAINER_NAME: 'web' }), entry(4, { MESSAGE: 'opened', _SYSTEMD_UNIT: 'session-4.scope', SYSLOG_IDENTIFIER: 'sudo' })].join('\n');
  await writeFile(join(dir, 'journalctl'), `#!/bin/sh\necho "$@" >> '${dir}/calls'\ncat <<'END'\n${print}\nEND\necho 'No access' >&2\nexit 1\n`, { mode: 0o755 });
  vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
  try {
    const got: JournalEntry[] = [];
    const follow = () => followJournal(join(dir, 'cursor'), async (entries) => { got.push(...entries); }, new AbortController().signal);
    await expect(follow()).rejects.toThrow('No access');
    await expect(follow()).rejects.toThrow('No access');
    expect(got.slice(0, 4)).toEqual([
      { message: 'ready', service: 'nginx', status: undefined, timestamp: 1_700_000_000_123, cursor: 'c1' },
      { message: 'hi', service: 'nginx', status: '3', timestamp: 1_700_000_000_123, cursor: 'c2' },
      { message: 'listening', service: 'web', status: undefined, timestamp: 1_700_000_000_123, cursor: 'c3' },
      { message: 'opened', service: 'sudo', status: undefined, timestamp: 1_700_000_000_123, cursor: 'c4' },
    ]);
    expect((await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n')).toEqual([expect.stringContaining('--since=@'), expect.stringContaining('--after-cursor=c4')]);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true });
  }
});
