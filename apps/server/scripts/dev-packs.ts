/**
 * Dev server for the integrations catalog (/integrations): Opsvorn in memory with 90 minutes of
 * telemetry from a dozen technologies, written straight into the metric, log and trace stores, so
 * detection, integration health and the installed packs' dashboards, monitors and log pipelines all
 * run on real data:
 *
 *   PostgreSQL     Datadog Agent   installed, monitors page Checkout; its replication-lag monitor was
 *                                  deleted, so it shows as missing
 *   Redis          Prometheus      installed; one monitor edited by hand, so it shows as modified
 *   RabbitMQ       Datadog Agent   installed, stopped reporting 45 minutes ago: no-data page on Payments
 *   nginx          OpenTelemetry   detected with auto-install on: the first detection run installs it
 *   Acme Billing   custom pack     1.0.0 imported and installed, then 1.1.0 imported: upgrade available
 *   Kafka, MySQL, Kubernetes, Node.js, Go, JVM and the OpenTelemetry Collector are detected (metrics,
 *   logs, and the checkout / payments / inventory services' traces); Elasticsearch last reported
 *   3 hours ago.
 *
 *   PORT        port for the UI/API (default 4034)
 *   PACKS_LIVE  0 disables the live feed (metrics and traces every 15 s, logs every minute)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { NamingScheme, PackInstallResult } from '../src/shared/packs';
import type { LogStatus, MetricKind, SpanKind } from '../src/shared/telemetry';
import { writeLogs } from '../src/telemetry/logs/store';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { board, count, definePack, dist, gauge, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../src/telemetry/packs/build';
import { BUILTIN_PACKS } from '../src/telemetry/packs/catalog';
import { metricIn, zPackDefinition, type PackDef, type PackDefInput } from '../src/telemetry/packs/model';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput, SpanInput } from '../src/telemetry/types';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MIN = 60_000;
const HOUR = 60 * MIN;
const HISTORY = 90 * MIN;
const LIVE_STEP = 15_000;

const port = Number(process.env.PORT?.trim() || 4034);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const LIVE = process.env.PACKS_LIVE?.trim() !== '0';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ the custom pack

const BH = '{host:$host}';

/** An in-house pack, as a team would write it: 1.1.0 adds a backlog monitor and warns on fewer failed invoices. */
function acmeBilling(version: '1.0.0' | '1.1.0'): PackDefInput {
  const v11 = version === '1.1.0';
  return definePack({
    id: 'acme-billing',
    name: 'Acme Billing',
    version,
    category: 'custom',
    description: 'Invoice runs, payment retries and ledger sync of the in-house billing service.',
    overview:
      'The billing service sends StatsD metrics from every worker: invoices generated and failed, payment retries, the job queue and how far the ledger sync is behind.\n\nOwned by the payments team; page #billing-oncall before touching the ledger.',
    logo: { monogram: 'AB', color: '#7c3aed' },
    author: 'Acme payments team',
    keywords: ['billing', 'invoices', 'statsd', 'ledger'],
    links: [{ label: 'Runbook', url: 'https://runbooks.example.com/billing' }],
    canonical: 'datadog',
    metrics: [
      count('billing.invoices.generated', 'invoice', 'Invoices generated.', undefined, true),
      count('billing.invoices.failed', 'invoice', 'Invoices that failed to generate.'),
      count('billing.payment_retries', 'retry', 'Card payments retried after a decline or timeout.'),
      gauge('billing.queue.depth', 'job', 'Billing jobs waiting for a worker.'),
      gauge('billing.ledger.sync_lag', 'second', 'How far the ledger sync is behind.'),
      dist('billing.run.duration', 'millisecond', 'Duration of one invoice run.'),
    ],
    sources: [
      {
        kind: 'statsd',
        title: 'StatsD from the billing workers',
        steps: [
          {
            title: 'Point the workers at Opsvorn',
            body: 'The workers already emit billing.* metrics over StatsD; send them to Opsvorn instead of the old Graphite relay.',
            snippet: { language: 'bash', code: 'STATSD_HOST={{statsdHost}}\nSTATSD_PORT={{statsdPort}}\nSTATSD_PREFIX=billing' },
          },
          { title: 'Restart the workers', body: 'The next invoice run reports within a minute and the pack shows as Detected.' },
        ],
      },
    ],
    dashboards: [
      board({
        title: 'Acme Billing overview',
        description: 'Invoice throughput and failures, payment retries, the job queue and ledger sync.',
        vars: ['host'],
        varMetric: 'billing.queue.depth',
        rows: [
          row(
            3,
            qv('Invoices generated', `sum:billing.invoices.generated${BH}.as_count()`, { reducer: 'sum', unit: 'invoice' }),
            qv('Failed invoices', `sum:billing.invoices.failed${BH}.as_count()`, { reducer: 'sum', unit: 'invoice' }),
            qv('Queue depth', `max:billing.queue.depth${BH}`, { unit: 'job', warn: 1000, crit: 5000 }),
            qv('Ledger lag', `max:billing.ledger.sync_lag${BH}`, { unit: 'second', precision: 1, warn: 300, crit: 600 }),
          ),
          row(
            5,
            ts('Invoices', [`sum:billing.invoices.generated${BH}.as_count()`, `sum:billing.invoices.failed${BH}.as_count()`], { display: 'bars' }),
            ts('Invoice run duration', [`avg:billing.run.duration${BH}`, `p95:billing.run.duration${BH}`], { unit: 'millisecond' }),
          ),
          row(
            5,
            ts('Payment retries', `sum:billing.payment_retries${BH} by {host}.as_count()`, { display: 'bars', w: 6 }),
            top('Queue depth by worker', `max:billing.queue.depth${BH} by {host}`, { unit: 'job', w: 3 }),
            monitorSummary('acme-billing', { w: 3, display: 'list' }),
          ),
        ],
      }),
    ],
    monitors: [
      metricMonitor('failed-invoices', 'Failed invoices', 'sum:billing.invoices.failed{*} by {host}.as_count()', {
        critical: 10,
        warning: v11 ? 3 : 5,
        aggregation: 'sum',
        multiAlert: true,
        severity: 'high',
        description: 'Invoices that failed to generate over 5 minutes, per worker.',
        message: msg('{{value}} invoices failed on {{group.host}}.', 'Check the worker logs for the failing customer and retry the run from the billing console.'),
      }),
      metricMonitor('ledger-lag', 'Ledger sync lag', 'max:billing.ledger.sync_lag{*} by {host}', {
        critical: 600,
        warning: 300,
        aggregation: 'max',
        multiAlert: true,
        severity: 'warning',
        description: 'The ledger sync is behind, so balances shown to customers are stale.',
        message: msg('The ledger sync on {{group.host}} is {{value}}s behind.'),
      }),
      ...(v11
        ? [
            metricMonitor('queue-backlog', 'Billing queue backlog', 'max:billing.queue.depth{*}', {
              critical: 5000,
              warning: 1000,
              aggregation: 'avg',
              severity: 'warning',
              description: 'Jobs are piling up faster than the workers drain them.',
              message: msg('The billing queue is backing up.', 'Scale the billing workers or pause the invoice run.'),
            }),
          ]
        : []),
    ],
  });
}

// ------------------------------------------------------------------ what each technology reports

interface Split {
  match: RegExp;
  /** Cluster-level metrics: only the first host reports them. */
  firstHost?: boolean;
  /** Extra tag sets (canonical tag names): one series per set. */
  sets: (host: string) => Array<Record<string, string>>;
}

interface Tech {
  def: PackDef;
  scheme: NamingScheme;
  hosts: string[];
  /** Tags on every series, canonical names (translated with the pack's tag map). */
  tags?: Record<string, string>;
  split?: Split[];
  /** Prometheus: the exporter's port (instance = host:port) and job. */
  port?: number;
  job?: string;
  /** Log `service` (defaults to the log source). */
  service?: string;
  /** Log samples never sent: fatal errors, panics and OOMs would page or look alarming. */
  quiet?: number[];
  /** Stopped reporting this long before startup (after 90 minutes of data). */
  stoppedAgo?: number;
}

const packDef = (id: string): PackDef => {
  const raw = BUILTIN_PACKS.find((p) => p.id === id);
  if (!raw) throw new Error(`No built-in pack "${id}"`);
  return zPackDefinition.parse(raw);
};

const pods = (host: string) => {
  const suffix = host === 'node-a' ? 'q2x7k' : 'm4z9w';
  return [
    { kube_deployment: 'checkout', pod_name: `checkout-6d8f9b7c5-${suffix}`, kube_container_name: 'checkout' },
    { kube_deployment: 'payments', pod_name: `payments-58c7b4d9f-${suffix}`, kube_container_name: 'payments' },
  ];
};

const TECHS: Tech[] = [
  { def: packDef('postgresql'), scheme: 'datadog', hosts: ['db-orders-1', 'db-orders-2'], tags: { db: 'orders' }, quiet: [3] },
  { def: packDef('redis'), scheme: 'prometheus', hosts: ['cache-1'], port: 9121, job: 'redis', split: [{ match: /^redis\.keys$/, sets: () => [{ db: 'db0' }] }] },
  { def: packDef('nginx'), scheme: 'otel', hosts: ['web-1', 'web-2'] },
  {
    def: packDef('kafka'),
    scheme: 'datadog',
    hosts: ['kafka-1', 'kafka-2', 'kafka-3'],
    tags: { kafka_cluster: 'prod-events' },
    split: [
      {
        match: /consumer_lag/,
        sets: () => [
          { topic: 'payments.events', consumer_group: 'ledger-writer' },
          { topic: 'orders.created', consumer_group: 'fulfilment' },
        ],
      },
      { match: /messages_in/, sets: () => [{ topic: 'payments.events' }, { topic: 'orders.created' }] },
    ],
  },
  { def: packDef('mysql'), scheme: 'otel', hosts: ['db-legacy-1'] },
  {
    def: packDef('kubernetes'),
    scheme: 'prometheus',
    hosts: ['node-a', 'node-b'],
    port: 10250,
    job: 'kubelet',
    tags: { kube_cluster_name: 'prod-eu', kube_namespace: 'shop' },
    quiet: [1],
    split: [
      { match: /^kubernetes_state\.deployment\./, firstHost: true, sets: () => [{ kube_deployment: 'checkout' }, { kube_deployment: 'payments' }] },
      { match: /./, sets: pods },
    ],
  },
  { def: packDef('nodejs'), scheme: 'datadog', hosts: ['app-1'], tags: { service: 'checkout' } },
  { def: packDef('go'), scheme: 'prometheus', hosts: ['app-2'], port: 2112, tags: { service: 'payments' }, service: 'payments', quiet: [3] },
  { def: packDef('jvm'), scheme: 'otel', hosts: ['app-3'], tags: { service: 'inventory' }, service: 'inventory', quiet: [2] },
  {
    def: packDef('opentelemetry'),
    scheme: 'otel',
    hosts: ['collector-1'],
    split: [
      { match: /^otelcol_exporter_/, sets: () => [{ exporter: 'otlphttp/opsvorn' }] },
      { match: /^otelcol_receiver_/, sets: () => [{ receiver: 'otlp', transport: 'grpc' }] },
    ],
  },
  {
    def: packDef('rabbitmq'),
    scheme: 'datadog',
    hosts: ['mq-1'],
    quiet: [2],
    stoppedAgo: 45 * MIN,
    split: [
      {
        match: /^rabbitmq\.queue\./,
        sets: () => [
          { rabbitmq_vhost: '/', rabbitmq_queue: 'payments.refunds' },
          { rabbitmq_vhost: '/', rabbitmq_queue: 'emails' },
        ],
      },
    ],
  },
  {
    def: packDef('elasticsearch'),
    scheme: 'prometheus',
    hosts: ['search-1'],
    port: 9114,
    job: 'elasticsearch',
    tags: { elastic_cluster: 'prod-search', node_name: 'es-search-1' },
    stoppedAgo: 3 * HOUR,
  },
  { def: zPackDefinition.parse(acmeBilling('1.0.0')), scheme: 'datadog', hosts: ['billing-1', 'billing-2'] },
];

/** Canonical values: gauges as is, rates and counts per second (counts are sent per interval). */
const LEVELS: Record<string, number> = {
  'postgresql.connections': 46,
  'postgresql.max_connections': 200,
  'postgresql.commits': 180,
  'postgresql.rollbacks': 0.5,
  'postgresql.buffer_hit': 9000,
  'postgresql.disk_read': 120,
  'postgresql.rows_fetched': 2500,
  'postgresql.rows_returned': 2500,
  'postgresql.rows_inserted': 40,
  'postgresql.rows_updated': 40,
  'postgresql.rows_deleted': 40,
  'postgresql.temp_bytes': 50_000,
  'postgresql.database_size': 14e9,
  'postgresql.replication_delay': 0.4,
  'postgresql.locks': 12,
  'postgresql.dead_rows': 18_000,
  'postgresql.live_rows': 2.4e6,
  'postgresql.seq_scans': 3,
  'postgresql.index_scans': 800,
  'postgresql.bgwriter.checkpoints_timed': 1 / 300,
  'redis.net.clients': 48,
  'redis.net.commands': 4200,
  'redis.mem.used': 1.3e9,
  'redis.mem.maxmemory': 4.29e9,
  'redis.mem.rss': 1.5e9,
  'redis.mem.fragmentation_ratio': 1.15,
  'redis.keys.expired': 25,
  'redis.stats.keyspace_hits': 3800,
  'redis.stats.keyspace_misses': 140,
  'redis.keys': 182_000,
  'redis.net.slaves': 1,
  'redis.rdb.changes_since_last': 1400,
  'nginx.net.connections': 140,
  'nginx.net.reading': 4,
  'nginx.net.writing': 18,
  'nginx.net.waiting': 118,
  'nginx.net.request_per_s': 950,
  'nginx.net.conn_opened_per_s': 85,
  'nginx.net.conn_handled_per_s': 85,
  'kafka.consumer_lag': 240,
  'kafka.messages_in.rate': 1800,
  'kafka.net.bytes_in.rate': 2.1e6,
  'kafka.net.bytes_out.rate': 4.6e6,
  'kafka.request.produce.time.avg': 4.5,
  'kafka.request.fetch_consumer.time.avg': 12,
  'mysql.performance.threads_connected': 32,
  'mysql.performance.threads_running': 4,
  'mysql.net.connections': 6,
  'mysql.performance.questions': 950,
  'mysql.performance.slow_queries': 0.02,
  'mysql.performance.com_select': 700,
  'mysql.performance.com_insert': 60,
  'mysql.performance.com_update': 45,
  'mysql.performance.com_delete': 8,
  'mysql.innodb.buffer_pool_read_requests': 12_000,
  'mysql.innodb.buffer_pool_reads': 30,
  'mysql.innodb.row_lock_waits': 0.2,
  'mysql.performance.created_tmp_disk_tables': 0.3,
  'mysql.replication.seconds_behind_master': 0.3,
  'kubernetes.cpu.usage.total': 3.5e8,
  'kubernetes.memory.usage': 420e6,
  'kubernetes.memory.limits': 1.07e9,
  'kubernetes_state.deployment.replicas_desired': 3,
  'kubernetes_state.deployment.replicas_available': 3,
  'kubernetes.network.rx_bytes': 1.8e6,
  'kubernetes.network.tx_bytes': 2.4e6,
  'nodejs.eventloop.delay.p99': 0.018,
  'nodejs.eventloop.utilization': 0.32,
  'v8js.memory.heap.used': 180e6,
  'v8js.memory.heap.limit': 2.19e9,
  'process.memory.usage': 310e6,
  'process.cpu.utilization': 0.28,
  'go.goroutine.count': 240,
  'go.memory.used': 92e6,
  'go.memory.gc.goal': 64e6,
  'go.memory.limit': 1.07e9,
  'go.memory.allocated': 6.5e6,
  'go.memory.allocations': 52_000,
  'go.processor.limit': 4,
  'go.schedule.duration': 25e-6,
  'process.runtime.go.gc.pause_ns': 350_000,
  'jvm.heap_memory': 640e6,
  'jvm.heap_memory_max': 2.15e9,
  'jvm.non_heap_memory': 180e6,
  'jvm.thread_count': 58,
  'jvm.cpu_load.process': 0.24,
  'jvm.loaded_classes': 14_200,
  'jvm.buffer_pool.direct.used': 32e6,
  'jvm.gc.duration': 0.012,
  otelcol_process_memory_rss: 210e6,
  otelcol_process_cpu_seconds: 0.06,
  otelcol_process_runtime_heap_alloc_bytes: 95e6,
  otelcol_receiver_accepted_spans: 850,
  otelcol_exporter_sent_spans: 850,
  otelcol_receiver_accepted_metric_points: 4200,
  otelcol_exporter_sent_metric_points: 4200,
  otelcol_receiver_accepted_log_records: 1600,
  otelcol_exporter_sent_log_records: 1600,
  otelcol_exporter_queue_size: 14,
  otelcol_exporter_queue_capacity: 1000,
  'rabbitmq.queue.messages': 180,
  'rabbitmq.queue.messages_ready': 150,
  'rabbitmq.queue.messages_unacknowledged': 30,
  'rabbitmq.queue.consumers': 4,
  'rabbitmq.queue.messages.publish.rate': 220,
  'rabbitmq.queue.messages.deliver_get.rate': 218,
  'rabbitmq.queue.messages.ack.rate': 216,
  'rabbitmq.node.mem_used': 820e6,
  'rabbitmq.node.mem_limit': 3.2e9,
  'rabbitmq.node.disk_free': 41e9,
  'rabbitmq.connections': 36,
  'elasticsearch.search.query.total': 160,
  'elasticsearch.search.query.time': 0.9,
  'elasticsearch.indexing.index.total': 420,
  'elasticsearch.thread_pool.search.queue': 1,
  'elasticsearch.thread_pool.search.active': 3,
  'elasticsearch.jvm.mem.heap_used': 2.6e9,
  'elasticsearch.jvm.mem.heap_max': 8.59e9,
  'elasticsearch.jvm.gc.collectors.old.collection_time': 0.003,
  'elasticsearch.docs.count': 48e6,
  'elasticsearch.number_of_nodes': 3,
  'billing.invoices.generated': 2.5,
  'billing.invoices.failed': 0.004,
  'billing.payment_retries': 0.2,
  'billing.queue.depth': 120,
  'billing.ledger.sync_lag': 4,
  'billing.run.duration': 850,
};
/** Healthy systems report none of these. */
const ZERO = /deadlock|failed|refused|rejected|evicted|aborted|unavailable|offline|under_replicated|alarm|waiting|unassigned|blocked|checkpoints_requested/;
/** Configuration and sizes: flat lines. */
const CONSTANT = /max|limit|capacity|number_of_nodes|consumers|slaves|replicas_desired|replicas_available|active_controller|database_size|live_rows|docs\.count/;
/** Pairs a monitor subtracts must move together (opened − handled > 0 means dropped connections). */
const TWINS: Record<string, string> = {
  'nginx.net.conn_handled_per_s': 'nginx.net.conn_opened_per_s',
  otelcol_exporter_sent_spans: 'otelcol_receiver_accepted_spans',
  otelcol_exporter_sent_metric_points: 'otelcol_receiver_accepted_metric_points',
  otelcol_exporter_sent_log_records: 'otelcol_receiver_accepted_log_records',
};

function fallbackLevel(unit: string | undefined): number {
  if (unit === 'byte') return 250e6;
  if (unit === 'fraction') return 0.3;
  if (unit === 'second') return 0.05;
  if (unit === 'millisecond') return 8;
  if (unit?.endsWith('/second')) return 50;
  return 20;
}

/** A deterministic number in [0, 1). */
const unitHash = (key: string) => createHash('md5').update(key).digest().readUInt32BE(0) / 2 ** 32;

interface Series {
  name: string;
  kind: MetricKind;
  scale: number;
  tags: Record<string, string>;
  host: string;
  level: number;
  constant: boolean;
  integer: boolean;
  noiseKey: string;
  phase: number;
}

function seriesOf(t: Tech): Series[] {
  const out: Series[] = [];
  const tagMap = t.def.tagMap?.[t.scheme] ?? {};
  const translate = (tags: Record<string, string>) => Object.fromEntries(Object.entries(tags).map(([k, v]) => [tagMap[k] ?? k, v]));
  for (const m of t.def.metrics) {
    const r = metricIn(t.def, m, t.scheme);
    if (!r) continue;
    const base = LEVELS[m.name] ?? (ZERO.test(m.name) ? 0 : fallbackLevel(m.unit));
    const split = t.split?.find((s) => s.match.test(m.name));
    const hosts = split?.firstHost ? t.hosts.slice(0, 1) : t.hosts;
    hosts.forEach((host, hi) => {
      (split ? split.sets(host) : [{}]).forEach((set, vi) => {
        const tags: Record<string, string> = { env: 'prod', ...translate({ ...t.tags, ...set }) };
        for (const pair of r.filter?.split(',') ?? []) {
          const i = pair.indexOf(':');
          if (i > 0) tags[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
        }
        if (t.scheme === 'prometheus') {
          tags.instance = `${host}:${t.port ?? 9100}`;
          tags.job ??= t.job ?? t.def.id;
        }
        const level = m.name === 'kafka.replication.active_controller_count' ? (hi === 0 ? 1 : 0) : base;
        out.push({
          name: r.name,
          kind: r.type,
          scale: r.scale ?? 1,
          tags,
          host,
          level,
          constant: CONSTANT.test(m.name),
          integer: r.type === 'gauge' && Number.isInteger(level),
          noiseKey: `${TWINS[m.name] ?? m.name}|${host}|${vi}`,
          phase: unitHash(host) * 2 * Math.PI,
        });
      });
    });
  }
  return out;
}

/** Histogram bucket bounds as multiples of the mean, and each of the bounds.length + 1 buckets' share of observations. */
const HIST_BOUNDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const HIST_SHARES = [0.08, 0.2, 0.3, 0.2, 0.1, 0.07, 0.04, 0.01];

function sampleAt(s: Series, t: number, stepSec: number): MetricSampleInput {
  const wave = 0.1 * Math.sin((2 * Math.PI * t) / (30 * MIN) + s.phase) + 0.05 * (2 * unitHash(`${s.noiseKey}|${t}`) - 1);
  const v = s.constant ? s.level : s.level * (1 + wave);
  const base = { name: s.name, kind: s.kind, timestamp: t, tags: s.tags, host: s.host };
  if (s.kind === 'distribution') {
    // Buckets cover every observation, so percentiles come from the whole sample.
    const mean = v / s.scale;
    const counts = HIST_SHARES.map((f) => Math.max(1, Math.round(f * 10 * stepSec)));
    const n = counts.reduce((a, b) => a + b, 0);
    return { ...base, value: mean, summary: { count: n, sum: mean * n, min: mean * 0.3, max: mean * 4 }, histogram: { bounds: HIST_BOUNDS.map((b) => b * mean), counts } };
  }
  if (s.kind === 'count') return { ...base, value: (v * stepSec) / s.scale };
  return { ...base, value: s.integer ? Math.round(v / s.scale) : v / s.scale };
}

// ------------------------------------------------------------------ logs

const WEIGHTS: Record<string, number> = { info: 12, warn: 3, error: 1, critical: 0 };
const UNSPECIFIED_WEIGHT = 4;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface LogPick {
  source: string;
  message: string;
  status: LogStatus;
  weight: number;
  attributes: Record<string, unknown>;
  tags: Record<string, string>;
}

const asStatus = (s: unknown): LogStatus | null => (s === 'critical' || s === 'error' || s === 'warn' || s === 'info' || s === 'debug' ? s : null);

function logPicks(t: Tech): LogPick[] {
  const out: LogPick[] = [];
  for (const l of t.def.logs) {
    l.samples.forEach((s, i) => {
      if (t.quiet?.includes(i)) return;
      const obj = typeof s === 'string' ? null : s;
      const status = asStatus(l.expect?.[String(i)]?.status) ?? asStatus(obj?.status);
      const weight = status ? (WEIGHTS[status] ?? 1) : UNSPECIFIED_WEIGHT;
      if (weight <= 0) return;
      out.push({ source: l.source, message: obj ? obj.message : (s as string), status: status ?? 'info', weight, attributes: obj?.attributes ?? {}, tags: obj?.tags ?? {} });
    });
  }
  return out;
}

/** Moves the samples' 2024-05-01 12:00:0x timestamps (in every format they use) to `t`. */
function freshen(text: string, t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  const y = String(d.getUTCFullYear());
  const mo = p(d.getUTCMonth() + 1);
  const day = p(d.getUTCDate());
  const mon = MONTHS[d.getUTCMonth()]!;
  return text
    .replace(/2024-05-01/g, `${y}-${mo}-${day}`)
    .replace(/2024\/05\/01/g, `${y}/${mo}/${day}`)
    .replace(/01\/May\/2024/g, `${day}/${mon}/${y}`)
    .replace(/01 May 2024/g, `${day} ${mon} ${y}`)
    .replace(/\b([IWEF])0501 /g, `$1${mo}${day} `)
    .replace(/\b240501\b/g, `${y.slice(2)}${mo}${day}`)
    .replace(/12:00:0\d/g, `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`);
}

function logsAt(t: Tech, picks: LogPick[], at: number): LogInput[] {
  if (!picks.length) return [];
  const total = picks.reduce((n, p) => n + p.weight, 0);
  return t.hosts.map((host) => {
    let r = unitHash(`${t.def.id}|${host}|${at}`) * total;
    const pick = picks.find((p) => (r -= p.weight) < 0) ?? picks[0]!;
    const ts = at + Math.floor(unitHash(`${host}|${at}|ms`) * 900);
    return {
      timestamp: ts,
      status: pick.status,
      message: freshen(pick.message, ts),
      service: t.service ?? pick.source,
      host,
      source: pick.source,
      env: 'prod',
      attributes: pick.attributes,
      tags: pick.tags,
    };
  });
}

// ------------------------------------------------------------------ traces

const hex = (bytes: number) => randomBytes(bytes).toString('hex');

interface SpanSpec {
  name: string;
  kind: SpanKind;
  ms: number;
  attributes: Record<string, unknown>;
}

const APPS = [
  {
    service: 'checkout',
    language: 'nodejs',
    host: 'app-1',
    root: { name: 'POST /api/orders', kind: 'server', ms: 38, attributes: { 'http.method': 'POST', 'http.route': '/api/orders', 'http.status_code': 201 } },
    children: [
      {
        name: 'SELECT orders',
        kind: 'client',
        ms: 7,
        attributes: { 'db.system': 'postgresql', 'db.name': 'orders', 'db.operation': 'SELECT', 'db.statement': 'SELECT * FROM orders WHERE customer_id = $1', 'server.address': 'db-orders-1' },
      },
      { name: 'GET', kind: 'client', ms: 0.8, attributes: { 'db.system': 'redis', 'db.operation': 'GET', 'db.statement': 'GET cart:?', 'server.address': 'cache-1' } },
    ],
  },
  {
    service: 'payments',
    language: 'go',
    host: 'app-2',
    root: { name: 'POST /v1/charges', kind: 'server', ms: 120, attributes: { 'http.method': 'POST', 'http.route': '/v1/charges', 'http.status_code': 200 } },
    children: [
      {
        name: 'payments.events publish',
        kind: 'producer',
        ms: 3,
        attributes: { 'messaging.system': 'kafka', 'messaging.destination.name': 'payments.events', 'messaging.operation': 'publish' },
      },
    ],
  },
  {
    service: 'inventory',
    language: 'java',
    host: 'app-3',
    root: { name: 'GET /inventory/{sku}', kind: 'server', ms: 24, attributes: { 'http.method': 'GET', 'http.route': '/inventory/{sku}', 'http.status_code': 200 } },
    children: [
      {
        name: 'SELECT inventory.stock',
        kind: 'client',
        ms: 6,
        attributes: { 'db.system': 'mysql', 'db.name': 'inventory', 'db.operation': 'SELECT', 'db.statement': 'SELECT qty FROM stock WHERE sku = ?', 'server.address': 'db-legacy-1' },
      },
    ],
  },
] satisfies Array<{ service: string; language: string; host: string; root: SpanSpec; children: SpanSpec[] }>;

function tracesAt(at: number): SpanInput[] {
  const out: SpanInput[] = [];
  for (const app of APPS) {
    const traceId = hex(16);
    const rootId = hex(8);
    const jitter = (key: string) => 0.6 + unitHash(`${app.service}|${key}|${at}`) * 0.9;
    const failed = unitHash(`${app.service}|err|${at}`) < 0.02;
    const startUs = at * 1000;
    const resourceAttributes = { 'service.name': app.service, 'telemetry.sdk.language': app.language, 'deployment.environment': 'prod', 'host.name': app.host };
    const common = { traceId, service: app.service, env: 'prod', host: app.host, version: '1.4.2', resourceAttributes, events: [], links: [] };
    let offsetUs = 1500;
    for (const [i, c] of app.children.entries()) {
      const durationUs = Math.round(c.ms * 1000 * jitter(`c${i}`));
      out.push({ ...common, spanId: hex(8), parentSpanId: rootId, name: c.name, kind: c.kind, startUs: startUs + offsetUs, durationUs, status: 'ok', attributes: c.attributes });
      offsetUs += durationUs + 400;
    }
    const rootUs = Math.max(offsetUs + 800, Math.round(app.root.ms * 1000 * jitter('root')));
    out.push({
      ...common,
      spanId: rootId,
      parentSpanId: null,
      name: app.root.name,
      kind: app.root.kind,
      startUs,
      durationUs: rootUs,
      status: failed ? 'error' : 'ok',
      statusMessage: failed ? 'upstream request timed out' : null,
      attributes: failed ? { ...app.root.attributes, 'http.status_code': 504 } : app.root.attributes,
    });
  }
  return out;
}

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host: '127.0.0.1',
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app, ctx } = opsvorn;

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

let cookie = '';
async function api<T = unknown>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Record<string, unknown> | undefined, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

async function seedWorkspace(t0: number) {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api<{ id: string }>('GET', '/auth/me');
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Array<{ id: string; type: string }>>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  const schedule = await api<{ id: string }>('POST', '/schedules', {
    name: 'Platform on-call',
    description: 'Weekly rotation.',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(t0 - 2 * 24 * HOUR).toISOString(), participants: [me.id] }],
  });
  const policy = await api<{ id: string }>('POST', '/escalation-policies', {
    name: 'Platform paging',
    repeat: 1,
    steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }],
  });
  const service = async (name: string, description: string) => (await api<{ id: string }>('POST', '/services', { name, description, escalationPolicyId: policy.id })).id;
  return { checkout: await service('Checkout', 'Cart and order APIs.'), payments: await service('Payments', 'Card processing, refunds and billing.') };
}

const SERIES = new Map(TECHS.map((t) => [t, seriesOf(t)]));
const PICKS = new Map(TECHS.map((t) => [t, logPicks(t)]));

async function backfill(t0: number): Promise<number> {
  let points = 0;
  for (const t of TECHS) {
    const end = t0 - (t.stoppedAgo ?? 0);
    const samples: MetricSampleInput[] = [];
    const logs: LogInput[] = [];
    for (let at = end - HISTORY; at <= end; at += MIN) {
      for (const s of SERIES.get(t)!) samples.push(sampleAt(s, at, 60));
      logs.push(...logsAt(t, PICKS.get(t)!, at));
    }
    // A stopped technology's series were last seen when it stopped.
    const res = await ingestMetrics(ctx, samples, { now: end, maxPastMs: HISTORY + 10 * MIN });
    if (res.rejected) console.warn(`  ${t.def.name}: ${res.rejected} samples rejected (${res.errors?.join('; ')})`);
    points += res.accepted;
    if (logs.length) await writeLogs(ctx, logs);
  }
  for (let at = t0 - HISTORY; at <= t0; at += MIN) await writeSpans(ctx, tracesAt(at));
  return points;
}

async function install(id: string, body: Record<string, unknown>): Promise<PackInstallResult> {
  return api<PackInstallResult>('POST', `/packs/${id}/install`, body);
}

const itemOf = (res: PackInstallResult, kind: string, key: string) => {
  const item = res.installation.items.find((i) => i.kind === kind && i.key === key);
  if (!item) throw new Error(`The ${res.installation.packId} pack has no ${kind} "${key}"`);
  return item;
};

async function seed(): Promise<void> {
  const t0 = Math.floor(Date.now() / MIN) * MIN;
  const svc = await seedWorkspace(t0);
  const points = await backfill(t0);
  console.log(`  ${points.toLocaleString('en-US')} metric points, logs and traces written`);
  await api('POST', '/packs/refresh');

  const pg = await install('postgresql', { scheme: 'datadog', serviceId: svc.checkout });
  await api('DELETE', `/monitors/${itemOf(pg, 'monitor', 'replication-lag').id}`);

  const redis = await install('redis', { scheme: 'prometheus' });
  const memory = itemOf(redis, 'monitor', 'memory-saturation');
  await api('PATCH', `/monitors/${memory.id}`, { description: 'Tuned for cache-1: maxmemory is 4 GB and allkeys-lru is on, so evictions start at 100%.' });

  await install('rabbitmq', { scheme: 'datadog' });
  await api('PUT', '/packs/rabbitmq/settings', { noData: { enabled: true, minutes: 30, serviceId: svc.payments, severity: 'high' } });

  await api('PUT', '/packs/nginx/settings', { autoInstall: true });

  await api('POST', '/packs/import', acmeBilling('1.0.0'));
  await install('acme-billing', {});
  await api('POST', '/packs/import?replace=true', acmeBilling('1.1.0'));
}

let liveTimer: NodeJS.Timeout | undefined;
let tick = 0;
let busy = false;

async function liveStep(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const at = Math.floor(Date.now() / LIVE_STEP) * LIVE_STEP;
    const samples: MetricSampleInput[] = [];
    const logs: LogInput[] = [];
    for (const t of TECHS) {
      if (t.stoppedAgo) continue;
      for (const s of SERIES.get(t)!) samples.push(sampleAt(s, at, LIVE_STEP / 1000));
      if (tick % 4 === 0) logs.push(...logsAt(t, PICKS.get(t)!, at));
    }
    await ingestMetrics(ctx, samples);
    if (logs.length) await writeLogs(ctx, logs);
    await writeSpans(ctx, tracesAt(at));
    tick++;
  } catch (err) {
    console.warn(`  Live feed: ${errorMessage(err)}`);
  } finally {
    busy = false;
  }
}

console.log(`\n  Seeding 90 minutes of telemetry from ${TECHS.length} technologies …`);
try {
  await seed();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();
if (LIVE) liveTimer = setInterval(() => void liveStep(), LIVE_STEP);

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (integrations dev) is running at ${baseUrl}/integrations

  Sign in:       ${EMAIL} / ${PASSWORD}
  Installed:     PostgreSQL (Datadog Agent, pages Checkout; its replication-lag monitor was deleted),
                 Redis (Prometheus; one monitor edited), RabbitMQ (silent for 45 minutes: no-data page
                 on Payments) and Acme Billing (custom pack; 1.1.0 imported, so an upgrade is waiting)
  Auto-install:  nginx (OpenTelemetry), on the first detection run a few seconds after start
  Detected:      Kafka, MySQL, Kubernetes, Node.js, Go, JVM, OpenTelemetry Collector and Elasticsearch
                 (last seen 3 hours ago)
  Live:          ${LIVE ? 'metrics and traces every 15 s, logs every minute (PACKS_LIVE=0 disables it)' : 'off'}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  if (liveTimer) clearInterval(liveTimer);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
