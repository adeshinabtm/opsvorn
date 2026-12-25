// Stub backend for the benchmark: accepts OTLP/HTTP and profiles (the Opsvorn SDK) and the Datadog
// Agent's trace, telemetry and profiling endpoints (dd-trace), discards the payloads and counts
// requests and bytes per path.
// run.mjs forks it and talks to it over IPC ('stats', 'reset').

import http from 'node:http';

/** @type {Map<string, { requests: number, bytes: number }>} */
let counts = new Map();

/** @param {http.ServerResponse} res @param {number} status @param {unknown} [body] */
function reply(res, status, body) {
  const data = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

const server = http.createServer((req, res) => {
  let bytes = 0;
  req.on('data', (chunk) => (bytes += chunk.length));
  req.on('end', () => {
    const p = (req.url || '/').split('?')[0];
    const c = counts.get(p) ?? { requests: 0, bytes: 0 };
    c.requests++;
    c.bytes += bytes;
    counts.set(p, c);
    if (p.startsWith('/v1/') || p === '/ingest') return reply(res, 200, {});
    if (p === '/profiling/v1/input') return reply(res, 200, {});
    if (/^\/v0\.[45]\/traces$/.test(p)) return reply(res, 200, { rate_by_service: { 'service:,env:': 1 } });
    if (p.startsWith('/telemetry/')) return reply(res, 202, {});
    // /sampling (Opsvorn remote sampling), /info and /v0.7/config (dd-trace discovery and remote
    // configuration) are answered like a backend without those features.
    return reply(res, 404, { error: 'not found' });
  });
});
server.keepAliveTimeout = 65_000;

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (process.send && address && typeof address === 'object') process.send({ type: 'listening', port: address.port });
});

process.on('message', (m) => {
  if (!process.send) return;
  if (m === 'reset') {
    counts = new Map();
    process.send({ type: 'reset' });
  } else if (m === 'stats') {
    let requests = 0;
    let bytes = 0;
    for (const c of counts.values()) {
      requests += c.requests;
      bytes += c.bytes;
    }
    process.send({ type: 'stats', requests, bytes, paths: Object.fromEntries(counts) });
  }
});
process.on('disconnect', () => process.exit(0));
