// Records what a real OpenTelemetry Collector sends to Opsvorn for a Kubernetes cluster, using the
// collector configs of the chart (deploy/kubernetes/opsvorn-k8s.yaml) against the fake cluster in
// fake-cluster.mjs. Only the cluster-access bits are swapped: kubeconfig auth to the fake API server,
// kubelet stats over plain HTTP, local ports, no host metrics. Every exporter is doubled with an
// OTLP/JSON copy, so each request is recorded in both encodings.
//
//   OTELCOL=/path/to/otelcol-contrib node apps/server/test/fixtures/kubernetes/record/record.mjs \
//     [--seconds 45] [--work DIR] [--fixtures apps/server/test/fixtures/kubernetes/otelcol-contrib-X.Y.Z] \
//     [--forward http://127.0.0.1:3000]   # also sends the protobuf requests to a running Opsvorn (OPSVORN_INGEST_KEY)
//
// Environment: OTELCOL (default: otelcol-contrib on PATH), OPSVORN_INGEST_KEY (with --forward),
// CLUSTER (cluster name, default "fixture"). Uses ports 14133, 14134, 14317, 14318, 14320 and 14321.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { parseAllDocuments, stringify } from 'yaml';
import { buildCluster, startFakeK8s, startRecorder } from './fake-cluster.mjs';

const REPO = new URL('../../../../../../', import.meta.url).pathname.replace(/\/$/, '');
const { values: args } = parseArgs({
  options: {
    seconds: { type: 'string', default: '45' },
    work: { type: 'string', default: `${REPO}/apps/server/test-results/k8s-record` },
    fixtures: { type: 'string' },
    forward: { type: 'string', default: '' },
  },
});
const OTELCOL = process.env.OTELCOL || 'otelcol-contrib';
const WORK = resolve(args.work);
const REC = `${WORK}/requests`;
// The node collector runs in ROOT and reads var/log/pods relative to it, so log.file.path looks like a
// node's /var/log/pods path minus the leading slash (no local paths end up in the recordings).
const ROOT = `${WORK}/root`;
const PODS = `${ROOT}/var/log/pods`;
const DURATION = Number(args.seconds) * 1000;
const FORWARD = args.forward.replace(/\/$/, '');
const KEY = process.env.OPSVORN_INGEST_KEY || 'fixture-ingest-key';
const CLUSTER = process.env.CLUSTER || 'fixture';
const API = 'http://127.0.0.1:14321';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (m) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

// Only ever clears a work directory this script created.
if (existsSync(WORK) && readdirSync(WORK).length && !existsSync(`${WORK}/.k8s-record`)) {
  console.error(`${WORK} is not empty and was not created by record.mjs; pick another --work directory`);
  process.exit(1);
}
rmSync(WORK, { recursive: true, force: true });
for (const d of [REC, `${WORK}/storage`, PODS]) mkdirSync(d, { recursive: true });
writeFileSync(`${WORK}/.k8s-record`, '');

// ------------------------------------------------------------------ collector configs from the chart
const docs = parseAllDocuments(readFileSync(`${REPO}/deploy/kubernetes/opsvorn-k8s.yaml`, 'utf8'))
  .map((d) => d.toJS())
  .filter(Boolean);
const relay = (name) => parseAllDocuments(docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name === name).data['relay.yaml'])[0].toJS();
const withJsonCopies = (cfg) => {
  for (const [name, exp] of Object.entries(cfg.exporters)) {
    const copy = structuredClone(exp);
    copy.encoding = 'json';
    copy.endpoint = exp.endpoint.replace('${env:OPSVORN_ENDPOINT}', '${env:OPSVORN_ENDPOINT}/json');
    cfg.exporters[`${name}/json`] = copy;
  }
  for (const p of Object.values(cfg.service.pipelines)) p.exporters = p.exporters.flatMap((e) => [e, `${e}/json`]);
  cfg.service.telemetry.metrics = { level: 'none' };
  return cfg;
};

const cluster = relay('opsvorn-k8s-cluster');
cluster.extensions.health_check.endpoint = '127.0.0.1:14133';
cluster.receivers.k8s_cluster.auth_type = 'kubeConfig';
cluster.receivers.k8s_cluster.collection_interval = '15s';
cluster.receivers.k8s_objects.auth_type = 'kubeConfig';
writeFileSync(`${WORK}/config-cluster.yaml`, stringify(withJsonCopies(cluster), { lineWidth: 0 }));

const node = relay('opsvorn-k8s-node');
node.extensions.health_check.endpoint = '127.0.0.1:14134';
node.extensions.file_storage.directory = `${WORK}/storage`;
node.receivers.otlp.protocols.grpc.endpoint = '127.0.0.1:14317';
node.receivers.otlp.protocols.http.endpoint = '127.0.0.1:14318';
const kubelet = node.receivers.kubelet_stats;
delete kubelet.insecure_skip_verify;
Object.assign(kubelet, { auth_type: 'none', endpoint: API, collection_interval: '15s' });
delete node.receivers.host_metrics;
const relative = (paths) => paths.map((p) => p.replace(/^\/var\/log\/pods\//, 'var/log/pods/'));
node.receivers.file_log.include = relative(node.receivers.file_log.include);
node.receivers.file_log.exclude = relative(node.receivers.file_log.exclude);
node.processors.k8s_attributes.auth_type = 'kubeConfig';
// Only env: the system detector would describe this machine, and the cloud detectors need a metadata service.
node.processors.resource_detection.detectors = ['env'];
delete node.processors.resource_detection.eks;
delete node.processors.resource_detection.system;
for (const p of Object.values(node.service.pipelines)) p.receivers = p.receivers.filter((r) => r !== 'host_metrics');
writeFileSync(`${WORK}/config-node.yaml`, stringify(withJsonCopies(node), { lineWidth: 0 }));

writeFileSync(
  `${WORK}/kubeconfig.yaml`,
  stringify({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name: 'fake', cluster: { server: API } }],
    contexts: [{ name: 'fake', context: { cluster: 'fake', user: 'fake' } }],
    'current-context': 'fake',
    users: [{ name: 'fake', user: { token: 'fake-token' } }],
  }),
);

const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  KUBECONFIG: `${WORK}/kubeconfig.yaml`,
  OPSVORN_ENDPOINT: 'http://127.0.0.1:14320',
  OPSVORN_INGEST_KEY: KEY,
  K8S_CLUSTER_NAME: CLUSTER,
  K8S_NODE_NAME: 'ip-10-0-1-23.ec2.internal',
  K8S_NODE_IP: '127.0.0.1',
  MY_POD_IP: '127.0.0.1',
  TZ: 'UTC',
};
for (const name of ['cluster', 'node']) {
  execFileSync(OTELCOL, ['validate', `--config=${WORK}/config-${name}.yaml`], { env, encoding: 'utf8' });
  log(`otelcol validate ${name}: ok`);
}

// ------------------------------------------------------------------ fake cluster + recorder
const c = buildCluster(t0);
const apiLog = createWriteStream(`${WORK}/api.log`);
const api = await startFakeK8s({ cluster: c, log: (m) => apiLog.write(`${new Date().toISOString()} ${m}\n`) });
const rec = await startRecorder({ dir: REC, forward: FORWARD, forwardKey: KEY, log });
log(`fake API ${API}, recorder :14320${FORWARD ? ` -> ${FORWARD}` : ''}`);

const procs = ['cluster', 'node'].map((name) => {
  const p = spawn(OTELCOL, [`--config=${WORK}/config-${name}.yaml`], { env, cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = createWriteStream(`${WORK}/otelcol-${name}.log`);
  p.stdout.pipe(out);
  p.stderr.pipe(out);
  log(`otelcol ${name} pid ${p.pid}`);
  return p;
});

// ------------------------------------------------------------------ scenario
await sleep(5_000);
const events = c.events();
for (const e of events) api.emit('events.k8s.io/v1/events', 'ADDED', e);
log(`emitted ${events.length} events`);

await sleep(3_000);
// Container logs as the kubelet writes them (CRI format), plus one docker json-file log.
const pod = (suffix) => c.pods.find((p) => p.metadata.name.endsWith(suffix));
const cri = (ms, stream, tag, line) => `${new Date(ms).toISOString().replace('Z', '123456Z')} ${stream} ${tag} ${line}\n`;
const logFile = (p, container, restart, lines) => {
  const dir = `${PODS}/${p.metadata.namespace}_${p.metadata.name}_${p.metadata.uid}/${container}`;
  mkdirSync(dir, { recursive: true });
  appendFileSync(`${dir}/${restart}.log`, lines.join(''));
};
const now = Date.now();
const pad = (n) => String(n).padStart(2, '0');
// Python logging's default asctime (2026-12-13 14:43:25,123) and klog's header (E1213 14:43:25.123456)
const pyTime = (ms) => new Date(ms).toISOString().replace('T', ' ').replace('.', ',').slice(0, 23);
const klogHeader = (level, ms) => {
  const d = new Date(ms);
  return `${level}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())} ${d.toISOString().slice(11, 23)}000`;
};
const ok = pod('k2x8p');
logFile(ok, 'checkout', 0, [
  cri(now - 4000, 'stdout', 'F', JSON.stringify({ level: 'info', msg: 'order placed', order_id: 'ord_7Hq2', amount_cents: 4599, dd: { trace_id: '0' } })),
  cri(now - 3000, 'stdout', 'F', JSON.stringify({ level: 'warn', msg: 'payment provider slow', provider: 'stripe', latency_ms: 2380 })),
  // A long line the runtime split into two partial (P) chunks.
  cri(now - 2000, 'stdout', 'P', `{"level":"info","msg":"cart snapshot","items":[${'"sku-1001",'.repeat(20)}`),
  cri(now - 2000, 'stdout', 'F', '"sku-9999"]}'),
]);
const crash = pod('zz9qp');
logFile(crash, 'checkout', 7, [
  cri(now - 6000, 'stdout', 'F', 'starting checkout 1.8.2 on :8080'),
  cri(now - 5000, 'stderr', 'F', 'WARN heap usage 497MiB of 512MiB limit'),
  cri(now - 4500, 'stderr', 'F', 'FATAL: JavaScript heap out of memory'),
]);
const job = c.pods.find((p) => p.metadata.name.startsWith('report-'));
logFile(job, 'report', 0, [
  cri(now - 5200, 'stderr', 'F', `${pyTime(now - 5200)} ERROR report: ledger sync failed after 3 attempts`),
  cri(now - 5000, 'stderr', 'F', 'Traceback (most recent call last):'),
  cri(now - 5000, 'stderr', 'F', '  File "/app/report.py", line 88, in <module>'),
  cri(now - 5000, 'stderr', 'F', 'psycopg.OperationalError: connection to server at "ledger-db" (10.0.3.9), port 5432 failed: timeout expired'),
]);
const dns = pod('4xk9s');
const dockerLine = (ms, stream, line) => `${JSON.stringify({ log: `${line}\n`, stream, time: new Date(ms).toISOString() })}\n`;
logFile(dns, 'coredns', 0, [
  dockerLine(now - 3000, 'stdout', '[INFO] plugin/reload: Running configuration SHA512 = 591cf328cccc12bc490481273e738df59329c62c0b729d94e8b61db9961c2fa5'),
  dockerLine(now - 2500, 'stdout', '[ERROR] plugin/errors: 2 ledger-db.shop.svc.cluster.local. A: read udp 10.0.1.57:41503->10.0.0.2:53: i/o timeout'),
]);
// klog, as most Kubernetes components write it
const proxy = pod('p4w2c');
logFile(proxy, 'kube-proxy', 0, [
  cri(now - 4000, 'stderr', 'F', `${klogHeader('I', now - 4000)}       1 server_linux.go:66] "Using iptables proxy"`),
  cri(now - 3500, 'stderr', 'F', `${klogHeader('E', now - 3500)}       1 reflector.go:158] "Unhandled Error" err="k8s.io/client-go/informers/factory.go:160: Failed to watch *v1.EndpointSlice: the server has asked for the client to provide credentials"`),
]);
// The collectors' own logs are excluded.
const self = `${PODS}/opsvorn_opsvorn-k8s-node-x2b9f_${randomBytes(4).toString('hex')}-0000-4000-8000-000000000001/otel-collector`;
mkdirSync(self, { recursive: true });
appendFileSync(`${self}/0.log`, cri(now, 'stderr', 'F', 'opsvorn collector self log (must be excluded)'));
log('wrote container logs');

await sleep(2_000);
// An application span through the node collector's OTLP receiver (k8s_attributes associates it by pod uid).
const span = {
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: 'checkout' } },
          { key: 'k8s.pod.uid', value: { stringValue: ok.metadata.uid } },
          { key: 'telemetry.sdk.language', value: { stringValue: 'nodejs' } },
          { key: 'telemetry.sdk.name', value: { stringValue: 'opentelemetry' } },
        ],
      },
      scopeSpans: [
        {
          scope: { name: '@opentelemetry/instrumentation-http', version: '0.57.1' },
          spans: [
            {
              traceId: randomBytes(16).toString('hex'),
              spanId: randomBytes(8).toString('hex'),
              name: 'POST /api/checkout',
              kind: 2,
              startTimeUnixNano: String(BigInt(Date.now() - 180) * 1_000_000n),
              endTimeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
              attributes: [
                { key: 'http.request.method', value: { stringValue: 'POST' } },
                { key: 'http.route', value: { stringValue: '/api/checkout' } },
                { key: 'http.response.status_code', value: { intValue: '201' } },
              ],
              status: {},
            },
          ],
        },
      ],
    },
  ],
};
const traceRes = await fetch('http://127.0.0.1:14318/v1/traces', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(span) });
log(`sent a span -> ${traceRes.status}`);

await sleep(10_000);
// The crash-looping pod restarts again: the event series grows, the pod changes.
const backoff = events.find((e) => e.reason === 'BackOff');
const bumped = structuredClone(backoff);
bumped.deprecatedCount = 42;
bumped.deprecatedLastTimestamp = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
api.emit('events.k8s.io/v1/events', 'MODIFIED', bumped);
const crashed = structuredClone(crash);
crashed.status.containerStatuses[0].restartCount = 8;
api.emit('v1/pods', 'MODIFIED', crashed);
log('emitted BackOff MODIFIED and a pod restart');

await sleep(Math.max(0, DURATION - (Date.now() - t0)));
log('stopping collectors');
await Promise.all(
  procs.map(
    (p) =>
      new Promise((done) => {
        p.on('exit', (code, sig) => {
          log(`pid ${p.pid} exited ${code ?? sig}`);
          done();
        });
        p.kill('SIGTERM');
      }),
  ),
);
await rec.close();
await api.close();
apiLog.end();

const recorded = readdirSync(REC)
  .filter((f) => !f.endsWith('.meta.json'))
  .sort();
log(`recorded ${recorded.length} requests in ${REC}`);
for (const name of ['cluster', 'node']) {
  const problems = readFileSync(`${WORK}/otelcol-${name}.log`, 'utf8')
    .split('\n')
    .filter((l) => /\t(warn|error)\t/.test(l));
  if (problems.length) log(`otelcol ${name} logged ${problems.length} warnings or errors:\n${problems.join('\n')}`);
}

// ------------------------------------------------------------------ fixtures
/** Names a request by what it carries (the collector and receiver behind it). */
function describeRequest(path, body) {
  if (path === '/k8s/otlp/v1/logs') return body.includes('events.k8s.io') ? 'k8s-events' : 'k8s-objects';
  if (path === '/v1/logs') return 'container-logs';
  if (path === '/v1/traces') return 'traces';
  if (path === '/v1/metrics') return body.includes('k8sclusterreceiver') ? 'k8s-cluster-metrics' : body.includes('kubeletstatsreceiver') ? 'kubelet-stats-metrics' : 'metrics';
  return path.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '');
}

if (args.fixtures) {
  const out = resolve(args.fixtures);
  if (existsSync(out)) for (const f of readdirSync(out)) if (f === 'requests.json' || /^\d+-[a-z0-9-]+\.(pb|json)(\.gz)?$/.test(f)) rmSync(`${out}/${f}`);
  mkdirSync(out, { recursive: true });
  const requests = [];
  let userAgent = null;
  for (const [i, f] of recorded.entries()) {
    const meta = JSON.parse(readFileSync(`${REC}/${f}.meta.json`, 'utf8'));
    const raw = readFileSync(`${REC}/${f}`);
    const gzip = String(meta.headers['content-encoding'] ?? '').includes('gzip');
    const body = (gzip ? gunzipSync(raw) : raw).toString('latin1');
    const json = meta.url.startsWith('/json/');
    const path = json ? meta.url.slice('/json'.length) : meta.url;
    const file = `${String(i + 1).padStart(2, '0')}-${describeRequest(path, body)}.${json ? 'json' : 'pb'}${gzip ? '.gz' : ''}`;
    writeFileSync(`${out}/${file}`, raw);
    userAgent ??= meta.headers['user-agent'] ?? null;
    requests.push({
      file,
      path,
      encoding: json ? 'json' : 'protobuf',
      contentType: meta.headers['content-type'],
      contentEncoding: meta.headers['content-encoding'] ?? null,
      at: meta.at,
      bytes: raw.length,
      decompressedBytes: meta.decompressed,
    });
  }
  const version = /\/(\d+\.\d+\.\d+)/.exec(userAgent ?? '')?.[1] ?? null;
  const index = {
    collector: { name: 'otelcol-contrib', version, userAgent },
    source: 'apps/server/test/fixtures/kubernetes/record/record.mjs with the configs of deploy/kubernetes/opsvorn-k8s.yaml',
    cluster: CLUSTER,
    startedAt: new Date(t0).toISOString(),
    requests,
  };
  writeFileSync(`${out}/requests.json`, `${JSON.stringify(index, null, 2)}\n`);
  log(`wrote ${requests.length} fixtures to ${out}`);
}
process.exit(0);
