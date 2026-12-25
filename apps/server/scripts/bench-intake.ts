/**
 * How much telemetry one server takes on this machine, and how fast it answers afterwards.
 *
 *   DATABASE_URL=postgres://localhost/opsvorn_bench pnpm --filter @opsvorn/server exec tsx scripts/bench-intake.ts
 *
 * Starts Opsvorn in a process of its own on an EMPTY, disposable database (in memory without DATABASE_URL), sends
 * OTLP logs, traces and metrics over HTTP as fast as they are accepted, then times typical questions.
 *
 *   --seconds   per signal (default 60)
 *   --clients   connections at a time (default 8)
 *   --batch     logs, spans or points per request (default 1000)
 *   --minutes   how far back the data reaches (default 60; metrics at most 55, because older points are refused)
 *   --signals   which to send, e.g. spans,metrics (default all)
 */
import { spawn } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';

const { values: args } = parseArgs({
  options: {
    seconds: { type: 'string', default: '60' },
    clients: { type: 'string', default: '8' },
    batch: { type: 'string', default: '1000' },
    minutes: { type: 'string', default: '60' },
    signals: { type: 'string', default: 'logs,spans,metrics' },
    port: { type: 'string', default: '3398' },
  },
});
const seconds = Number(args.seconds);
const clients = Number(args.clients);
const batch = Number(args.batch);
const spanMs = Number(args.minutes) * 60_000;
const base = `http://localhost:${args.port}`;
const databaseUrl = process.env.DATABASE_URL;

// ------------------------------------------------------------------ data

const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)]!;
const hex = (length: number) => Array.from({ length }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const SERVICES = ['checkout', 'payments', 'catalog', 'search', 'gateway', 'accounts', 'orders', 'shipping', 'email', 'reports', 'billing', 'inventory'];
const HOSTS = Array.from({ length: 40 }, (_, i) => `node-${i + 1}`);
const ROUTES = ['/api/cart', '/api/orders/{id}', '/api/products', '/api/search', '/api/login', '/api/checkout'];
const attr = (key: string, value: string | number) => ({ key, value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value } });
const resource = (service: string, host: string) => ({
  attributes: [attr('service.name', service), attr('host.name', host), attr('deployment.environment.name', 'prod'), attr('service.version', '4.12.0'), attr('k8s.namespace.name', 'shop')],
});
const nano = (ms: number) => `${Math.round(ms * 1000)}000`;
/** Senders report what just happened: a request holds a few seconds of data, and later requests hold later data. */
const someTime = (part: number) => Date.now() - spanMs * (1 - part) - Math.random() * 10_000;

function logs(part: number) {
  const status = Math.random();
  const records = Array.from({ length: batch }, () => {
    const code = Math.random() < 0.03 ? 500 : 200;
    const took = Math.round(20 + Math.random() ** 4 * 2000);
    const route = pick(ROUTES);
    return {
      timeUnixNano: nano(someTime(part)),
      severityText: code === 500 ? 'ERROR' : Math.random() < 0.05 ? 'WARN' : 'INFO',
      traceId: hex(32),
      spanId: hex(16),
      body: { stringValue: code === 500 ? `POST ${route} failed: connection to payments-db timed out after ${took} ms (order ${hex(8)})` : `GET ${route} finished with ${code} in ${took} ms for customer ${Math.floor(Math.random() * 1e5)}` },
      attributes: [attr('http.route', route), attr('http.response.status_code', code), attr('duration', took), attr('client.address', `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`), attr('customer.id', Math.floor(Math.random() * 1e5)), attr('request.id', hex(24))],
    };
  });
  return { path: '/v1/logs', items: batch, body: { resourceLogs: [{ resource: resource(pick(SERVICES), pick(HOSTS)), scopeLogs: [{ scope: { name: status > 0.5 ? 'http' : 'app' }, logRecords: records }] }] } };
}

function traces(part: number) {
  const perTrace = 8;
  const byService = new Map<string, unknown[]>();
  for (let t = 0; t < batch / perTrace; t++) {
    const traceId = hex(32);
    const start = someTime(part);
    const failed = Math.random() < 0.03;
    let parent = '';
    for (let i = 0; i < perTrace; i++) {
      const spanId = hex(16);
      const service = SERVICES[(t + i) % SERVICES.length]!;
      const took = 10 + Math.random() ** 3 * 800;
      const list = byService.get(service) ?? [];
      list.push({
        traceId,
        spanId,
        ...(parent ? { parentSpanId: parent } : {}),
        name: i % 3 === 2 ? 'SELECT orders' : `GET ${pick(ROUTES)}`,
        kind: i % 3 === 2 ? 3 : 2,
        startTimeUnixNano: nano(start + i * 5),
        endTimeUnixNano: nano(start + i * 5 + took),
        attributes: i % 3 === 2 ? [attr('db.system.name', 'postgresql'), attr('db.query.text', 'select * from orders where id = $1')] : [attr('http.route', pick(ROUTES)), attr('http.response.status_code', failed ? 500 : 200)],
        status: failed && i === perTrace - 1 ? { code: 2, message: 'timed out' } : {},
      });
      byService.set(service, list);
      parent = spanId;
    }
  }
  const items = [...byService.values()].reduce((n, l) => n + l.length, 0);
  return { path: '/v1/traces', items, body: { resourceSpans: [...byService].map(([service, spans]) => ({ resource: resource(service, pick(HOSTS)), scopeSpans: [{ scope: { name: 'http' }, spans }] })) } };
}

/** 2,000 series that report every 15 seconds, sent the way a collector does: many series, one time. */
let tick = 0;
function metrics() {
  const NAMES = ['http.server.active_requests', 'process.cpu.utilization', 'process.memory.usage', 'db.client.connections.usage', 'queue.depth'];
  const reach = Math.min(spanMs, 55 * 60_000);
  const steps = Math.floor(reach / 15_000);
  const time = nano(Date.now() - reach + (tick % steps) * 15_000);
  const offset = Math.floor(tick++ / steps);
  const metricsOf = (host: string) => NAMES.map((name) => ({
    name: offset ? `${name}.${offset}` : name,
    gauge: { dataPoints: Array.from({ length: Math.ceil(batch / 40 / NAMES.length) }, (_, i) => ({ timeUnixNano: time, asDouble: Math.random() * 100, attributes: [attr('pod', `pod-${i}`)] })) },
  }));
  const resourceMetrics = HOSTS.map((host, i) => ({ resource: resource(SERVICES[i % SERVICES.length]!, host), scopeMetrics: [{ scope: { name: 'app' }, metrics: metricsOf(host) }] }));
  return { path: '/v1/metrics', items: HOSTS.length * NAMES.length * Math.ceil(batch / 40 / NAMES.length), body: { resourceMetrics } };
}

// ------------------------------------------------------------------ the server

const server = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/index.ts', import.meta.url))], {
  env: { ...process.env, PORT: args.port, HOST: '127.0.0.1', OPSVORN_BASE_URL: base, OPSVORN_LOG_LEVEL: 'warn', OPSVORN_HOST_METRICS: 'false', ...(databaseUrl ? {} : { OPSVORN_DATA_DIR: ':memory:' }) },
  stdio: ['ignore', 'inherit', 'inherit'],
});
process.on('exit', () => server.kill());
let memory = 0;
const { execFileSync } = await import('node:child_process');
setInterval(() => {
  try {
    memory = Math.max(memory, Number(execFileSync('ps', ['-o', 'rss=', '-p', String(server.pid)]).toString()) / 1024);
  } catch {
    // The server has stopped.
  }
}, 2000).unref();

for (let i = 0; ; i++) {
  if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) break;
  if (i > 120) throw new Error('The server did not start');
  await new Promise((r) => setTimeout(r, 500));
}

let cookie = '';
async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}/api/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie, origin: base, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  cookie ||= res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  if (!res.ok) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}
await api('/auth/setup', { email: 'bench@example.com', password: `bench-${hex(12)}`, name: 'Bench', organization: 'Bench' });
const { token } = await api<{ token: string }>('/ingest-keys', { name: 'Benchmark' });

// ------------------------------------------------------------------ intake

const number = (n: number) => Math.round(n).toLocaleString('en-US');
const mb = (bytes: number) => bytes / 1024 / 1024;

async function send(name: string, make: (part: number) => { path: string; items: number; body: unknown }) {
  // Requests are prepared first, so this script's own work doesn't slow the server down. Each one is sent once:
  // the server stores a span or point that it already has only once.
  const requests = Math.ceil(seconds * (name === 'metrics' ? 60 : 25) * (1000 / batch));
  const prepared = Array.from({ length: requests }, (_, i) => {
    const { path, items, body } = make(i / requests);
    const json = Buffer.from(JSON.stringify(body));
    return { path, items, size: json.length, gz: gzipSync(json, { level: 1 }) };
  });
  const until = Date.now() + seconds * 1000;
  let items = 0;
  let bytes = 0;
  let refused = 0;
  let rejected = 0;
  let next = 0;
  const times: number[] = [];
  const started = performance.now();
  await Promise.all(
    Array.from({ length: clients }, async () => {
      while (Date.now() < until && next < prepared.length) {
        const request = prepared[next++]!;
        const t = performance.now();
        const res = await fetch(base + request.path, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', authorization: `Bearer ${token}` }, body: new Uint8Array(request.gz) });
        const text = await res.text();
        if (res.status === 429 || res.status === 503) {
          refused++;
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        if (!res.ok) throw new Error(`${request.path}: ${res.status} ${text.slice(0, 300)}`);
        times.push(performance.now() - t);
        const partial = (JSON.parse(text || '{}') as { partialSuccess?: Record<string, unknown> }).partialSuccess ?? {};
        const lost = Number(Object.entries(partial).find(([key]) => key.startsWith('rejected'))?.[1] ?? 0);
        rejected += lost;
        items += request.items - lost;
        bytes += request.size;
      }
    }),
  );
  const took = (performance.now() - started) / 1000;
  times.sort((a, b) => a - b);
  if (next >= prepared.length) console.log(`All ${number(next)} prepared requests of ${name} were sent before the time was over`);
  const at = (q: number) => Math.round(times[Math.min(times.length - 1, Math.floor(q * times.length))] ?? 0);
  console.log(`${name.padEnd(8)} ${number(items / took).padStart(8)}/s  ${mb(bytes / took).toFixed(1).padStart(6)} MB/s  ${number(items).padStart(11)} in total  request p50 ${at(0.5)} ms, p95 ${at(0.95)} ms${refused ? `  (${refused} asked to slow down)` : ''}${rejected ? `  (${number(rejected)} rejected)` : ''}`);
}

console.log(`\n${clients} clients, ${number(batch)} items per request, ${seconds} s per signal, spread over ${args.minutes} minutes\n`);
for (const [name, make] of Object.entries({ logs, spans: traces, metrics })) if (args.signals.split(',').includes(name)) await send(name, make);

// ------------------------------------------------------------------ questions

const to = Date.now();
const from = to - spanMs;
const spans = (measure: object, groupBy?: string[]) => ({ queries: [{ name: 'a', source: 'spans', query: '', measure, entryOnly: true, ...(groupBy ? { groupBy } : {}) }], from, to });
const QUESTIONS: Array<[string, string, unknown]> = [
  ['Newest error logs of one service', '/logs/search', { query: 'service:checkout status:error', from, to, limit: 100 }],
  ['Logs that contain a phrase', '/logs/search', { query: '"timed out after"', from, to, limit: 100 }],
  ['Logs with one attribute value', '/logs/search', { query: '@http.route:/api/checkout @http.response.status_code:500', from, to, limit: 100 }],
  ['Log volume by status', '/telemetry/query', { queries: [{ name: 'a', source: 'logs', query: '', measure: { agg: 'count' }, groupBy: ['status'] }], from, to }],
  ['Request rate by service', '/telemetry/query', spans({ agg: 'count' }, ['service'])],
  ['p95 latency by service', '/telemetry/query', spans({ agg: 'p95', field: '@duration' }, ['service'])],
  ['Average metric by host', '/telemetry/query', { queries: [{ name: 'a', source: 'metrics', query: 'avg:process.cpu.utilization{*} by {host}' }], from, to }],
];
console.log('');
for (const [name, path, body] of QUESTIONS) {
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    await api(path, body);
    times.push(performance.now() - t);
  }
  console.log(`${name.padEnd(34)} first ${number(times[0]!).padStart(6)} ms, then ${number(Math.min(...times.slice(1)))} ms`);
}

console.log(`\nServer memory at most ${number(memory)} MB`);
if (databaseUrl) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  await client.query('analyze');
  const { rows } = await client.query<{ name: string; bytes: string; rows: string }>(
    `select relname as name, pg_total_relation_size(c.oid) as bytes, greatest(reltuples, 0) as rows from pg_class c join pg_namespace n on n.oid = relnamespace
     where relkind = 'r' and nspname = 'public' order by 2 desc limit 8`,
  );
  console.log('\nLargest tables');
  for (const r of rows) console.log(`  ${r.name.padEnd(30)} ${number(mb(Number(r.bytes))).padStart(8)} MB  ${number(Number(r.rows)).padStart(12)} rows`);
  await client.end();
}
server.kill();
process.exit(0);
