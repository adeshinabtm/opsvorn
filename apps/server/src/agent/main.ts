import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseHostTags } from '../shared/infrastructure';
import { HostCollector, localHostName } from '../telemetry/hosts/collect';
import { VERSION } from '../version';
import { startListeners } from './listeners';
import { followJournal, type JournalEntry, LogFiles } from './logs';
import { Unacceptable } from './outbox';
import { otlpServer, readBody, tracerHandler } from './relay';
import { Workload, type WorkloadEvent } from './workload';

function stopWith(problem: string): never {
  console.error(problem);
  process.exit(1);
}

const env = process.env;
const endpoint = URL.parse(env.OPSVORN_URL ?? '');
if (!endpoint || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash ||
    !(endpoint.protocol === 'https:' || endpoint.protocol === 'http:' && (['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.hostname.endsWith('.localhost')))) {
  stopWith('OPSVORN_URL must be the HTTPS address of your workspace, such as https://opsvorn.example.com. Plain HTTP works only on this machine.');
}
const origin = endpoint.origin;
const token = (env.OPSVORN_INGEST_KEY_FILE ? await readFile(env.OPSVORN_INGEST_KEY_FILE, 'utf8') : env.OPSVORN_INGEST_KEY)?.trim();
if (!token || !/^vgi_[\w-]+$/.test(token)) stopWith('Set OPSVORN_INGEST_KEY or OPSVORN_INGEST_KEY_FILE to an ingest key of your workspace. It starts with vgi_.');
const hostName = env.OPSVORN_HOSTNAME?.trim() || localHostName();
const provider = env.OPSVORN_CLOUD_PROVIDER?.trim() || (await cloudOf());
const region = env.OPSVORN_CLOUD_REGION?.trim() || env.AWS_REGION || env.GOOGLE_CLOUD_REGION || env.REGION_NAME || (await regionOf(provider).catch(() => ''));
const placeTags = { ...parseHostTags(env.OPSVORN_TAGS), env: env.OPSVORN_ENV?.trim() || 'production', cloud_provider: provider, ...(region && { cloud_region: region }) };
const tags = { ...placeTags, service: env.OPSVORN_SERVICE?.trim() || 'host', opsvorn_agent: 'true' };
const port = Number(env.OPSVORN_OTLP_PORT ?? 4318);
if (!Number.isInteger(port) || port < 1 || port > 65535) stopWith('OPSVORN_OTLP_PORT must be a port number.');
/** Another address to listen on, such as the one of the Docker network, whose containers cannot reach the loopback address of the host. */
const otherAddress = env.OPSVORN_OTLP_HOST?.trim().replace(/^127\.0\.0\.1$|^localhost$/, '') || undefined;
const everyAddress = otherAddress === '0.0.0.0';
if (otherAddress && !isIPv4(otherAddress)) stopWith('OPSVORN_OTLP_HOST must be an IPv4 address of this machine, such as 172.17.0.1 for containers in Docker.');
const ownNames = ['localhost', '127.0.0.1', 'host.docker.internal', otherAddress].map((name) => `${name}:${port}`);
/** Each path with the service and the log source that were given for it: `shop=/srv/shop/app.log`, `shop:ruby=/srv/shop/app.log`. A JSON array of such entries works too. */
const paths = new Map((env.OPSVORN_LOG_FILES ?? '').replace(/^\s*\["?|"?\]\s*$/g, '').split(/"?,\s*"?/).map((s) => s.trim()).filter(Boolean).map((entry) => {
  const [, service, source = service, path = ''] = /^(?:([\w.-]+)(?::([\w.-]+))?=)?(.*)$/s.exec(entry) ?? [];
  return [path, { service, source }] as const;
}));
if (paths.size > 50 || [...paths.keys()].some((path) => !isAbsolute(path))) {
  stopWith('OPSVORN_LOG_FILES must list up to 50 absolute paths, separated by commas. A path may contain * and start with a service name, such as nginx=/var/log/nginx/*.log.');
}
/** Ports are off by default, except the one given as standard. */
function listenPort(name: string, standard: number | null = null) {
  const value = env[name]?.trim();
  if (!value) return standard;
  if (/^(?:0|off|no|false)$/i.test(value)) return null;
  const chosen = Number(value);
  if (!Number.isInteger(chosen) || chosen < 1 || chosen > 65535) stopWith(`${name} must be a port number, or 0 to turn it off.`);
  return chosen;
}
const ports = {
  grpc: listenPort('OPSVORN_GRPC_PORT', 4317), tracing: listenPort('OPSVORN_TRACING_PORT', 8126),
  statsd: listenPort('OPSVORN_STATSD_PORT', 8125), syslog: listenPort('OPSVORN_SYSLOG_PORT'), graphite: listenPort('OPSVORN_GRAPHITE_PORT'),
  netflow: listenPort('OPSVORN_NETFLOW_PORT'), traps: listenPort('OPSVORN_TRAPS_PORT'),
};
const listenHost = env.OPSVORN_LISTEN_HOST?.trim() || undefined;
if (listenHost && !isIPv4(listenHost)) stopWith('OPSVORN_LISTEN_HOST must be an IPv4 address of this machine, or 0.0.0.0 to receive from other machines on every address.');
const listenAddresses = everyAddress || listenHost === '0.0.0.0'
  ? ['0.0.0.0', '::1']
  : [...new Set(['127.0.0.1', '::1', otherAddress, listenHost])].filter((a) => a !== undefined);
/** Each address with the name that was given for it: `payments=http://localhost:9102/metrics`. */
const prometheus = (env.OPSVORN_SCRAPE ?? '').split(/[,\s]+/).filter(Boolean).map((entry) => {
  const [, name, address = entry] = /^([\w.-]+)=(.*)$/.exec(entry) ?? [];
  const url = URL.parse(address);
  if (!url || !/^https?:$/.test(url.protocol)) stopWith('OPSVORN_SCRAPE must list web addresses, separated by commas. Each may start with a name, such as payments=http://localhost:9102/metrics.');
  return { name: name ?? url.host, url: url.href };
});
if (prometheus.length > 50) stopWith('OPSVORN_SCRAPE may list up to 50 addresses.');
const isOn = (value = '') => /^(?:true|yes|on|1)$/i.test(value.trim());
const journal = isOn(env.OPSVORN_JOURNAL);
const state = env.OPSVORN_STATE_DIR || join(homedir(), '.opsvorn-agent');
const watching = isOn(env.OPSVORN_WORKLOAD_SECURITY) && process.platform === 'linux';
if (isOn(env.OPSVORN_WORKLOAD_SECURITY) && !watching) console.warn('Workload security only works on Linux, so it stays off here.');
if (paths.size || journal || watching) await mkdir(state, { recursive: true, mode: 0o700 });
const collector = new HostCollector({ hostName, agentVersion: VERSION, tags, log: (line) => console.warn(line) });

/** What went wrong. fetch hides the reason, such as an unknown host or a refused connection, in the cause. */
function message(err: unknown): string {
  if (!(err instanceof Error)) return 'Unexpected error';
  const cause: unknown = err.cause instanceof AggregateError ? err.cause.errors[0] : err.cause;
  return cause instanceof Error && cause.message ? `${err.message} (${cause.message})` : err.message;
}

function refused(what: string, status: number) {
  if (status === 401 || status === 403) return new Error(`The ingest key was refused (HTTP ${status}). Create a new one in your workspace and set OPSVORN_INGEST_KEY.`);
  const text = `${what} (HTTP ${status}).`;
  return [400, 413, 415, 422].includes(status) ? new Unacceptable(text) : new Error(text);
}

/** Cloud machines name their maker in the firmware tables Linux exposes. */
async function cloudOf(): Promise<string> {
  const firmware = (field: string) => readFile(`/sys/class/dmi/id/${field}`, 'utf8').then((s) => s.trim(), () => '');
  const vendor = await firmware('sys_vendor');
  if (/^amazon/i.test(vendor)) return 'aws';
  if (/^google/i.test(vendor)) return 'gcp';
  // Any Hyper-V machine has the vendor Microsoft. This tag is Azure's own.
  return (await firmware('chassis_asset_tag')) === '7783-7084-3265-9085-8269-3286-77' ? 'azure' : 'other';
}

/** Asks the metadata service of the cloud, which only its own machines can reach. */
async function regionOf(cloud: string): Promise<string> {
  const ask = async (url: string, headers: Record<string, string>, method = 'GET') => {
    const res = await fetch(url, { method, headers, redirect: 'error', signal: AbortSignal.timeout(2000) });
    return res.ok ? (await res.text()).trim() : '';
  };
  if (cloud === 'aws') {
    const session = await ask('http://169.254.169.254/latest/api/token', { 'x-aws-ec2-metadata-token-ttl-seconds': '60' }, 'PUT');
    return ask('http://169.254.169.254/latest/meta-data/placement/region', { 'x-aws-ec2-metadata-token': session });
  }
  if (cloud === 'azure') return ask('http://169.254.169.254/metadata/instance/compute/location?api-version=2021-02-01&format=text', { metadata: 'true' });
  // projects/123/zones/europe-west1-b
  if (cloud === 'gcp') return (await ask('http://169.254.169.254/computeMetadata/v1/instance/zone', { 'metadata-flavor': 'Google' })).replace(/^.*\/|-[a-z]$/g, '');
  return '';
}

function request(path: string, { headers, ...init }: { method: string; headers: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> }) {
  return fetch(origin + path, { ...init, headers: { ...headers, authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
}

async function send(path: string, body: string | Uint8Array<ArrayBuffer>, type = 'application/json', encoding?: string) {
  return request(path, { method: 'POST', body, headers: { 'content-type': type, ...(encoding && { 'content-encoding': encoding }) } });
}

type Report = Awaited<ReturnType<typeof collector.collect>>;
/** Reports that could not be sent yet, for up to 10 minutes. */
const unsent: Report[] = [];

async function reportHost() {
  const report = await collector.collect();
  if (!report.samples.length) throw new Error('No host samples collected.');
  report.host.meta = { ...report.host.meta, cloud: { provider, region } };
  unsent.push(report);
  unsent.splice(0, unsent.length - 40);
  for (let next = unsent.shift(); next; next = unsent.shift()) {
    try {
      await sendReport(next);
    } catch (err) {
      if (!(err instanceof Unacceptable)) unsent.unshift(next);
      throw err;
    }
  }
  lastReport = Date.now();
}

async function sendReport({ host, samples }: Report) {
  for (let i = 0; i < samples.length; i += 1000) {
    const batch = samples.slice(i, i + 1000);
    const res = await send('/api/v1/agent/metrics', JSON.stringify({ host, samples: batch }));
    if (!res.ok) throw refused('Host metrics were refused', res.status);
    const result: { accepted: number; rejected: number } = await res.json();
    if (result.rejected || result.accepted !== batch.length) throw new Unacceptable('Not all metrics were accepted. Check your workspace usage limits.');
  }
}

const tagList = (all: object) => Object.entries(all).map(([key, value]) => `${key}:${value}`);

/** A level at its usual places in a line, such as `ERROR`, `[error]`, `error:` or `level=error`, but not in a path such as /error. */
const LEVEL = /\b(FATAL|CRITICAL|ERROR|WARN(?:ING)?|INFO|DEBUG)\b|(?:^|[[: ])([Ff]atal|[Cc]rit(?:ical)?|[Ee]rror|[Ww]arn(?:ing)?|[Ii]nfo|[Dd]ebug)[\]:]|\blevel=["']?(\w+)/;

/** The workspace reads the fields of a JSON line, including the service it may name itself. */
function record(line: string, { service, source = 'opsvorn-agent' }: { service?: string; source?: string } = {}) {
  return {
    message: line, hostname: hostName, ddsource: source,
    ddtags: tagList({ ...tags, ...(service && { service }) }).join(','),
    status: line.startsWith('{') ? undefined : LEVEL.exec(line)?.slice(1).find(Boolean),
  };
}

async function sendLogs(records: object[]) {
  const res = await send('/api/v2/logs', JSON.stringify(records));
  await res.body?.cancel();
  if (res.ok) return;
  const err = refused(`${records.length} log lines were refused`, res.status);
  if (!(err instanceof Unacceptable)) throw err;
  console.error(`${err.message} They are skipped.`);
}

const logs = new LogFiles([...paths.keys()], join(state, 'logs.json'), origin, (lines, path) => sendLogs(lines.map((line) => record(line, paths.get(path)))), (line) => console.warn(line), message);

const ownFiles = (env.OPSVORN_WATCH_FILES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (ownFiles.some((path) => !isAbsolute(path))) stopWith('OPSVORN_WATCH_FILES must list absolute paths, separated by commas. A path may contain *.');
const root = env.OPSVORN_HOST_ROOT?.trim().replace(/\/$/, '') || undefined;
const workload = watching ? new Workload({ stateFile: join(state, 'workload.json'), root, files: ownFiles }) : undefined;
const workloadRecord = ({ line, at }: WorkloadEvent) => ({ ...record(line, { source: 'workload' }), timestamp: at, status: 'info' });

function watchWorkload(workload: Workload) {
  const auditLog = new LogFiles([`${root ?? ''}/var/log/audit/audit.log`], join(state, 'audit.json'), origin, async (lines) => workload.auditLines(lines), () => undefined, message);
  repeat('Watching programs', 100, async () => {
    const start = performance.now();
    workload.programs();
    // On a machine that starts very many programs, this takes a twentieth of one processor at most.
    await delay((performance.now() - start) * 20);
  });
  repeat('Reading the audit log', 1000, () => auditLog.round());
  repeat('Watching files', 10_000, () => workload.files());
  repeat('Watching ports', 10_000, async () => workload.ports());
  repeat('Sending what programs do', 2000, async () => {
    workload.report();
    await workload.flush((events) => sendLogs(events.map(workloadRecord)));
  });
}

function journalRecord({ message, service, status, timestamp }: JournalEntry) {
  const line = record(message, { service, source: 'journald' });
  return { ...line, timestamp, status: status ?? line.status };
}

/** Prints a problem once rather than at each attempt, and says when it is over. */
function reporter(what: string) {
  let problem = '';
  return (now = '') => {
    if (now !== problem) (now ? console.error : console.log)(`${what}: ${now || 'working again.'}`);
    problem = now;
  };
}

const destinations = new Map([
  ['/v1/logs', '/v1/logs'], ['/v1/metrics', '/v1/metrics'], ['/v1/traces', '/v1/traces'], ['/v1/events', '/api/v1/events'],
].map(([from = '', path = '']) => [from, { path, report: reporter(`Forwarding ${from}`) }]));

async function relay(req: IncomingMessage, path: string) {
  const type = req.headers['content-type']?.split(';')[0]?.toLowerCase();
  const event = path === '/api/v1/events';
  if (type !== 'application/json' && (event || type !== 'application/x-protobuf')) return new Response('Unsupported media type', { status: 415 });
  const encoding = req.headers['content-encoding'];
  if (encoding && (event || !['gzip', 'deflate'].includes(encoding))) return new Response('Unsupported encoding', { status: 415 });
  const data = await readBody(req, 8 * 1024 * 1024);
  if (!data) return new Response('Payload too large', { status: 413 });
  if (!event) return send(path, data, type, encoding);
  const item = JSON.parse(data.toString('utf8'));
  if (!item || typeof item !== 'object' || !item.title || (item.tags && !Array.isArray(item.tags))) return new Response('Expected an event with a title and optional tags', { status: 400 });
  return send(path, JSON.stringify({
    ...item, host: hostName, service: item.service ?? tags.service, env: item.env ?? tags.env,
    source: 'opsvorn-agent', tags: [...(item.tags ?? []), ...tagList(tags)],
  }));
}

/** Reports what went wrong on the way to the workspace. */
async function reported(report: (problem?: string) => void, sending: Promise<Response>) {
  try {
    const res = await sending;
    // Tracing libraries ask for things the workspace does not have, which is an answer too.
    report(res.ok || res.status === 404 || res.status === 304 ? '' : refused('Not accepted', res.status).message);
    return res;
  } catch (err) {
    report(message(err));
    throw err;
  }
}
const grpcReports = new Map(['/v1/logs', '/v1/metrics', '/v1/traces'].map((path) => [path, reporter(`Forwarding ${path.slice(4)} received over gRPC`)]));
const otlp = () => otlpServer((path, data) => reported(grpcReports.get(path)!, send(path, new Uint8Array(data), 'application/x-protobuf')));
const tracerReport = reporter('Forwarding traces of Datadog libraries');
const tracer = tracerHandler((path, { headers, ...init }) => reported(tracerReport, request(`/datadog/agent${path}`, { ...init, headers: { ...headers, 'x-opsvorn-host': hostName } })));

let lastReport = 0;
async function handle(req: IncomingMessage, res: ServerResponse) {
  // Web pages must not be able to use the agent, even when their name leads to this machine.
  if (req.headers.origin || !(everyAddress || ownNames.includes(req.headers.host ?? ''))) return void res.writeHead(403).end();
  if (req.method === 'GET' && req.url === '/healthz') {
    const failedFiles = logs.problems.size;
    const ready = Date.now() - lastReport < 60_000 && !failedFiles;
    return void res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ ready, lastReport, failedFiles }));
  }
  const to = destinations.get(req.url ?? '');
  if (req.method !== 'POST' || !to) return void res.writeHead(404).end();
  try {
    const upstream = await relay(req, to.path);
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'text/plain' }).end(body);
    to.report(upstream.ok ? '' : refused('Not accepted', upstream.status).message);
  } catch (err) {
    if (err instanceof SyntaxError) return void res.writeHead(400).end('Invalid JSON event');
    to.report(message(err));
    res.writeHead(503).end('Upstream unavailable');
  }
}

const stop = new AbortController();

function repeat(what: string, everyMs: number, job: (works: () => void) => Promise<void>) {
  const report = reporter(what);
  const run = async () => {
    const problem = await job(report).then(() => '', message);
    if (!stop.signal.aborted) report(problem);
    if (!stop.signal.aborted) setTimeout(() => void run(), everyMs).unref();
  };
  void run();
}

const shown = new Set<string>();
/** Prints each problem with received data once. */
function skipped(count: number, errors: string[]) {
  const problem = errors[0] ?? 'no reason was given.';
  if (shown.has(problem) || shown.size >= 100) return;
  shown.add(problem);
  console.warn(`${count} received ${count === 1 ? 'item was' : 'items were'} skipped: ${problem}`);
}

async function sendReceived(data: Uint8Array<ArrayBuffer>) {
  const res = await send('/api/v1/agent/relay', data, 'application/json', 'gzip');
  const answer = (await res.json().catch(() => null)) as { rejected?: number; errors?: string[] } | null;
  if (!res.ok) throw refused('The workspace did not accept received data', res.status);
  if (answer?.rejected) skipped(answer.rejected, answer.errors ?? []);
}

const absentAddresses = new Set<string>();
/** Docker can start, and give this machine its address, after the agent. */
function absent(address: string) {
  if (absentAddresses.has(address)) return;
  absentAddresses.add(address);
  console.warn(`This machine has no address ${address} yet. The agent uses it as soon as it appears.`);
}

let listeners: ReturnType<typeof startListeners> | undefined;
const address = everyAddress ? '0.0.0.0' : '127.0.0.1';
const server = createServer(handle);
const other = createServer(handle);
server.once('error', (err) => stopWith(`Cannot listen on ${address}:${port}: ${err.message}. Set OPSVORN_OTLP_PORT to a free port.`));
server.listen(port, address, () => {
  console.log(`Opsvorn Agent ${VERSION} listening on ${address}:${port} for ${origin}`);
  if (otherAddress && !everyAddress) repeat(`Listening on ${otherAddress}:${port}`, 15_000, async () => {
    if (other.listening) return;
    await once(other.listen(port, otherAddress), 'listening').catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EADDRNOTAVAIL') throw err;
      absent(otherAddress);
    });
  });
  repeat('Reporting this host', 15_000, reportHost);
  listeners = startListeners({
    host: hostName, tags: placeTags, ports, addresses: listenAddresses, prometheus, otlp, tracer: (req, res) => void tracer(req, res), post: sendReceived, repeat, message, skipped, absent,
    graphiteTemplates: (env.OPSVORN_GRAPHITE_TEMPLATES ?? '').split(/[;\n]/).map((s) => s.trim()).filter(Boolean),
  });
  if (paths.size) repeat('Collecting log files', 2000, () => logs.round());
  if (workload) watchWorkload(workload);
  if (journal) repeat('Collecting the system journal', 15_000, (works) => followJournal(join(state, 'journal.cursor'), async (entries) => {
    await sendLogs(entries.map(journalRecord));
    works();
  }, stop.signal));
});
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
  stop.abort();
  server.close();
  other.close();
  listeners?.close().catch((err: unknown) => console.error(message(err)));
});
