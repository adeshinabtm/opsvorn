import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { HostCollector, localHostName } from '../telemetry/hosts/collect';
import { VERSION } from '../version';

const env = process.env;
const endpoint = URL.parse(env.OPSVORN_URL ?? '');
if (!endpoint || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash ||
    !(endpoint.protocol === 'https:' || endpoint.protocol === 'http:' && (['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.hostname.endsWith('.localhost')))) {
  throw new Error('OPSVORN_URL must be your HTTPS workspace origin. Plain HTTP is only supported on loopback.');
}
const origin = endpoint.origin;
const token = (env.OPSVORN_INGEST_KEY_FILE ? await readFile(env.OPSVORN_INGEST_KEY_FILE, 'utf8') : env.OPSVORN_INGEST_KEY)?.trim();
if (!token || !/^vgi_[\w-]+$/.test(token)) throw new Error('Set OPSVORN_INGEST_KEY_FILE or OPSVORN_INGEST_KEY to a workspace ingest key.');
const hostName = env.OPSVORN_HOSTNAME?.trim() || localHostName();
const provider = env.OPSVORN_CLOUD_PROVIDER?.trim() || 'other';
const region = env.OPSVORN_CLOUD_REGION?.trim() || env.AWS_REGION || env.GOOGLE_CLOUD_REGION || env.REGION_NAME || '';
const tags = {
  service: env.OPSVORN_SERVICE?.trim() || 'host', env: env.OPSVORN_ENV?.trim() || 'production',
  cloud_provider: provider, ...(region && { cloud_region: region }), opsvorn_agent: 'true',
};
const port = Number(env.OPSVORN_OTLP_PORT ?? 4318);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('OPSVORN_OTLP_PORT must be a valid local port.');
const paths: unknown = JSON.parse(env.OPSVORN_LOG_FILES ?? '[]');
if (!Array.isArray(paths) || paths.length > 50 || paths.some((p) => typeof p !== 'string' || !isAbsolute(p))) {
  throw new Error('OPSVORN_LOG_FILES must be a JSON array of up to 50 absolute paths.');
}
const files = new Set<string>(paths);
const state = env.OPSVORN_STATE_DIR || join(homedir(), '.opsvorn-agent');
if (files.size) await mkdir(state, { recursive: true, mode: 0o700 });
const collector = new HostCollector({ hostName, agentVersion: VERSION, tags, log: (line) => console.warn(line) });
const message = (err: unknown) => err instanceof Error ? err.message : 'Unexpected error';

async function send(path: string, body: string | Uint8Array<ArrayBuffer>, type = 'application/json', encoding?: string) {
  return fetch(origin + path, {
    method: 'POST', body, headers: { authorization: `Bearer ${token}`, 'content-type': type, ...(encoding && { 'content-encoding': encoding }) },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
}

async function reportHost() {
  const { host, samples } = await collector.collect();
  if (!samples.length) throw new Error('No host samples collected.');
  host.meta = { ...host.meta, cloud: { provider, region } };
  for (let i = 0; i < samples.length; i += 1000) {
    const batch = samples.slice(i, i + 1000);
    const res = await send('/api/v1/agent/metrics', JSON.stringify({ host, samples: batch }));
    if (!res.ok) throw new Error(`Host metrics were refused (HTTP ${res.status}).`);
    const result: { accepted: number; rejected: number } = await res.json();
    if (result.rejected || result.accepted !== batch.length) throw new Error('Not all metrics were accepted. Check your workspace usage limits.');
  }
}

const hostTags = Object.entries(tags).map(([k, v]) => `${k}:${v}`);
function record(line: string) {
  let fields: Record<string, unknown> = {};
  if (line.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fields = Object.fromEntries(Object.entries(parsed));
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      // A line that starts with a brace can still be plain text.
    }
  }
  return {
    ...fields, message: typeof fields.message === 'string' ? fields.message : line, hostname: hostName,
    service: typeof fields.service === 'string' ? fields.service : tags.service, ddsource: 'opsvorn-agent', ddtags: hostTags.join(','),
    status: fields.status ?? fields.level ?? /\b(error|warn|fatal|debug|info)\b/i.exec(line)?.[1]?.toLowerCase() ?? 'info',
  };
}

interface Cursor { file: string; offset: number }

/** One writer per state directory. Commit offsets only after a complete batch is accepted. */
async function tail(path: string) {
  const checkpoint = join(state, createHash('sha256').update(`${origin}\0${path}`).digest('hex') + '.json');
  let cursor: Cursor | undefined;
  try {
    cursor = JSON.parse(await readFile(checkpoint, 'utf8'));
    if (!cursor || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0) throw new Error('Invalid log checkpoint.');
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && err.code === 'ENOENT')) throw err;
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Log path must be a regular file.');
    const file = `${stat.dev}:${stat.ino}`;
    let offset = cursor ? (cursor.file === file && cursor.offset <= stat.size ? cursor.offset : 0) : stat.size;
    if (offset < stat.size) {
      const chunk = Buffer.alloc(256 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      let end = 0;
      const lines = [];
      while (end < bytesRead && lines.length < 500) {
        const newline = chunk.indexOf(10, end);
        if (newline < 0 || newline >= bytesRead) break;
        const line = chunk.toString('utf8', end, newline).replace(/\r$/, '');
        if (line) lines.push(record(line));
        end = newline + 1;
      }
      if (!end && bytesRead === chunk.length) throw new Error('A log line exceeds 256 KiB. Split it before resuming collection.');
      if (lines.length) {
        const res = await send('/api/v2/logs', JSON.stringify(lines));
        await res.body?.cancel();
        if (!res.ok) throw new Error(`Log batch refused (HTTP ${res.status}).`);
      }
      offset += end;
    }
    if (file !== cursor?.file || offset !== cursor.offset) {
      const temp = `${checkpoint}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify({ file, offset }), { mode: 0o600 });
      await rename(temp, checkpoint);
    }
  } finally {
    await handle.close();
  }
}

const destinations = new Map([
  ['/v1/logs', '/v1/logs'], ['/v1/metrics', '/v1/metrics'], ['/v1/traces', '/v1/traces'], ['/v1/events', '/api/v1/events'],
]);

async function relay(req: IncomingMessage, path: string) {
  const type = req.headers['content-type']?.split(';')[0]?.toLowerCase();
  const event = path === '/api/v1/events';
  if (type !== 'application/json' && (event || type !== 'application/x-protobuf')) return new Response('Unsupported media type', { status: 415 });
  const encoding = req.headers['content-encoding'];
  if (encoding && (event || !['gzip', 'deflate'].includes(encoding))) return new Response('Unsupported encoding', { status: 415 });
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8 * 1024 * 1024) return new Response('Payload too large', { status: 413 });
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  if (!event) return send(path, data, type, encoding);
  const item = JSON.parse(data.toString('utf8'));
  if (!item || typeof item !== 'object' || !item.title || (item.tags && !Array.isArray(item.tags))) return new Response('Expected an event with a title and optional tags', { status: 400 });
  return send(path, JSON.stringify({
    ...item, host: hostName, service: item.service ?? tags.service, env: item.env ?? tags.env,
    source: 'opsvorn-agent', tags: [...(item.tags ?? []), ...hostTags],
  }));
}

let lastReport = 0;
const failedFiles = new Set<string>();
const server = createServer(async (req, res) => {
  if (req.headers.origin || ![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host ?? '')) return void res.writeHead(403).end();
  if (req.method === 'GET' && req.url === '/healthz') {
    const ready = Date.now() - lastReport < 60_000 && !failedFiles.size;
    return void res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ ready, lastReport, failedFiles: failedFiles.size }));
  }
  const path = destinations.get(req.url ?? '');
  if (req.method !== 'POST' || !path) return void res.writeHead(404).end();
  try {
    const upstream = await relay(req, path);
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'text/plain' }).end(body);
    if (!upstream.ok) console.error(`Opsvorn ${req.url} returned HTTP ${upstream.status}.`);
  } catch (err) {
    if (err instanceof SyntaxError) return void res.writeHead(400).end('Invalid JSON event');
    console.error(`Opsvorn forwarding failed: ${message(err)}`);
    res.writeHead(503).end('Upstream unavailable');
  }
});

let stopped = false;
async function pump() {
  if (Date.now() - lastReport >= 15_000) {
    try {
      await reportHost();
      lastReport = Date.now();
    } catch (err) {
      console.error(`Opsvorn Agent: ${message(err)}`);
    }
  }
  for (const file of files) {
    try {
      await tail(file);
      failedFiles.delete(file);
    } catch (err) {
      if (!failedFiles.has(file)) console.error(`Cannot collect ${file}: ${message(err)}`);
      failedFiles.add(file);
    }
  }
  if (!stopped) setTimeout(() => void pump(), 2000).unref();
}

server.listen(port, '127.0.0.1', () => {
  console.log(`Opsvorn Agent ${VERSION} listening on 127.0.0.1:${port} for ${origin}`);
  void pump();
});
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  stopped = true;
  server.close();
});
