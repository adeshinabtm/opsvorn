/**
 * Data Streams Monitoring demo data: hours of messaging traffic over Kafka, SQS and RabbitMQ whose
 * pathways come from the traces alone, a Datadog-instrumented pair that only reports pipeline_stats,
 * broker lag metrics for a group that is not traced, monitors, and a live feed.
 *
 *   checkout ─orders─▶ payments ─payments.completed─┬▶ notifications ─email-jobs (SQS)─▶ email-sender
 *                                                   └▶ search-indexer ─▶ Elasticsearch
 *   inventory ─inventory.updates (RabbitMQ)─▶ catalog
 *   ledger ─ledger.entries─▶ reporting        (Datadog tracers: pipeline_stats and offsets only)
 *   orders ─▶ fraud-detector                   (not traced: kafka.consumer_group.lag metrics only)
 *
 * Every producer and consumer uses a different instrumentation style (OpenTelemetry semantic
 * conventions old and new, the AWS SDK, Datadog's span tags), as real fleets do. The story:
 *   - about 2 h 15 min ago a full reindex saturated Elasticsearch and search-indexer fell up to six
 *     minutes behind on payments.completed: its lag monitor paged Search, was acknowledged with a note
 *     and recovered;
 *   - for the last 40 minutes the SMTP relay has been throttling email-sender (421 Too many
 *     connections): emails now wait ~45 s in email-jobs and the latency monitor warns;
 *   - the card processor outage of the main story makes some payment captures time out;
 *   - checkout 2.15.0 publishes a new orders schema version.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { alertLogs, alerts, notifications } from '../src/db/schema';
import { createAlert, resolveServiceAlerts } from '../src/engine/alerts';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import type { SpanKind } from '../src/shared/telemetry';
import { ddIndexingFor, encodeDdSketch } from '../src/telemetry/datastreams/ddsketch';
import { readLagMetrics } from '../src/telemetry/datastreams/lag';
import { emitLagMetrics } from '../src/telemetry/datastreams/metrics';
import { dsmDedupKey, evaluateDsmMonitors, evaluateTarget, monitorFrom, RULE_LABELS, targetLabel, type DsmMonitor, type Evaluation } from '../src/telemetry/datastreams/monitors';
import { ingestPipelineStats } from '../src/telemetry/datastreams/pipeline-stats';
import { processCheckpoints } from '../src/telemetry/datastreams/process';
import { iso, rows } from '../src/telemetry/datastreams/sql';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';
import type { DemoSeed } from './demo-kit';
import type { DemoApi } from './demo-observability';
import { CLUSTER, createShop, ENV, HOSTS, HOUR, MINUTE, Random, REGION, seeded, type Lang, type Pod, type Service } from './demo-shop';

type Json = Record<string, any>;

export interface DataStreamsSeedOptions {
  /** On-call services the monitors page (Opsvorn service ids). */
  services?: { checkout?: string; payments?: string; search?: string };
  /** Channels told about warnings and recoveries (the demo's ops webhook). */
  channelIds?: string[];
  /** Hours of history (default 6, at most 23). */
  hours?: number;
  /** Start of the main demo story (ms): the card processor outage began 34 minutes before it. */
  storyStart?: number;
  /** Errors of the live feed, and progress when `verbose`. */
  log?: (message: string) => void;
  verbose?: boolean;
}

export interface DataStreamsSeed {
  lines: string[];
  /** Starts the live feed (a traced order every 20 s, broker metrics, Datadog stats every minute). */
  start(): void;
  stop(): Promise<void>;
}

const DENSE_MINUTES = 150;
const KEEP_MINUTES = 60;
const CHUNK = 10 * MINUTE;
const LIVE_TICK = 20_000;
const EMAIL_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/email-jobs';
const KAFKA = { 'server.address': 'kafka-1.shop.internal', 'server.port': 9092 };
const RABBIT = { 'server.address': 'rabbitmq-0.shop.internal', 'server.port': 5672, 'network.protocol.name': 'amqp' };
const SMTP_421 = '421 4.7.0 Too many connections, try again later';
const DD_HASH = { ledger: '12893407123850298374', reporting: '5527781937465207783' };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const ns = (ms: number) => BigInt(Math.round(ms)) * 1_000_000n;

/** Traffic level over the day: a slow swell and a faster wobble around 1. */
const load = (t: number) => 1 + 0.18 * Math.sin((2 * Math.PI * t) / (3 * HOUR)) + 0.07 * Math.sin((2 * Math.PI * t) / (47 * MINUTE));

/** search-indexer's extra delay (s) for messages produced `m` minutes from the seed: the reindex. */
const searchDelayS = (m: number) => (m < -135 || m > -100 ? 0 : m <= -120 ? ((m + 135) / 15) * 360 : ((-100 - m) / 20) * 360);
const REINDEX = (m: number) => m >= -136 && m <= -100;

/** How long an email waits in email-jobs (ms): fine until the SMTP relay starts throttling 40 min ago. */
const emailDelayMs = (m: number) => {
  if (m <= -40) return 400;
  if (m <= 0) return 400 + ((m + 40) / 40) ** 1.5 * 44_600;
  return 45_000 + 8_000 * Math.sin((2 * Math.PI * m) / 20);
};
/** SMTP throttling, 0 → 1 over the last 40 minutes. */
const throttle = (m: number) => clamp((m + 40) / 40, 0, 1);

/** Offsets of a traced topic: each traced message stands for `weight` messages spread over the partitions. */
class Topic {
  private produced = 0;
  private seq = 0;
  private readonly base: number[];
  constructor(
    readonly name: string,
    readonly partitions: number,
    base: number,
  ) {
    this.base = Array.from({ length: partitions }, (_, p) => base + p * 7_919 + ((p * 104_729) % 5_003));
  }
  next(weight: number): { partition: number; offset: number } {
    const partition = this.seq++ % this.partitions;
    const offset = this.base[partition]! + Math.floor(this.produced / this.partitions);
    this.produced += weight;
    return { partition, offset };
  }
}

/** "notifications-7d9f8b6c4-x2k9p"-style pods on the shop's Kubernetes nodes. */
function service(rand: Random, name: string, lang: Lang, version: string, nodes: string[]): Service {
  const letters = 'bcdfghjklmnpqrstvwxz2456789';
  const word = (n: number) => Array.from({ length: n }, () => letters[Math.floor(rand.next() * letters.length)]).join('');
  const replicaSet = word(9);
  const pods: Pod[] = nodes.map((n, i) => ({ name: `${name}-${replicaSet}-${word(5)}`, host: HOSTS.find((h) => h.name === n)!, ip: `10.42.${i + 11}.${rand.int(10, 250)}` }));
  return { name, lang, pods, versions: [[0, version]] };
}

const exception = (atMs: number, type: string, message: string, stacktrace: string) => ({
  timeUs: Math.round(atMs * 1000),
  name: 'exception',
  attributes: { 'exception.type': type, 'exception.message': message, 'exception.stacktrace': stacktrace },
});

const SMTP_STACK = `Traceback (most recent call last):
  File "/app/email_sender/worker.py", line 88, in handle
    smtp.send_message(message)
  File "/usr/local/lib/python3.12/smtplib.py", line 986, in send_message
    return self.sendmail(from_addr, to_addrs, flatmsg, mail_options, rcpt_options)
  File "/usr/local/lib/python3.12/smtplib.py", line 887, in sendmail
    raise SMTPSenderRefused(code, resp, from_addr)
smtplib.SMTPSenderRefused: (421, b'4.7.0 Too many connections, try again later', 'orders@acme.shop')`;

const CAPTURE_STACK = `goroutine 1184 [running]:
acme.shop/payments/internal/capture.(*Worker).Handle(0xc000a1e2d0, {0x1a2b3c0, 0xc0004f6e10}, 0xc0011c8000)
	/src/internal/capture/worker.go:112 +0x2a4
acme.shop/payments/internal/kafka.(*Consumer).dispatch(0xc0001b6480, 0xc0011c8000)
	/src/internal/kafka/consumer.go:87 +0x1b0`;

/** The span generator: one traced order or inventory update at a time. */
function createTraffic(storyStart: number, now0: number) {
  const shop = createShop(storyStart);
  const rand = new Random(seeded(0xd5a7));
  const topology = new Random(seeded(0xd5a));
  const S = {
    checkout: shop.services.checkout,
    payments: shop.services.payments,
    catalog: shop.services.catalog,
    notifications: service(topology, 'notifications', 'nodejs', '3.4.0', ['k8s-node-a1', 'k8s-node-b2']),
    emailSender: service(topology, 'email-sender', 'python', '1.9.2', ['k8s-node-a2', 'k8s-node-c1']),
    searchIndexer: service(topology, 'search-indexer', 'java', '2.7.1', ['k8s-node-b1', 'k8s-node-c1']),
    inventory: service(topology, 'inventory', 'go', '4.12.0', ['k8s-node-a2', 'k8s-node-b2']),
  };
  const orders = new Topic('orders', 6, 18_204_000);
  const completed = new Topic('payments.completed', 4, 9_873_000);

  const resources = new Map<string, Record<string, unknown>>();
  const resourceOf = (svc: Service, pod: Pod, version: string) => {
    const key = `${pod.name}|${version}`;
    let r = resources.get(key);
    if (!r) {
      r = {
        'service.name': svc.name,
        'service.version': version,
        'deployment.environment.name': ENV,
        'k8s.cluster.name': CLUSTER,
        'k8s.namespace.name': 'shop',
        'k8s.deployment.name': svc.name,
        'k8s.pod.name': pod.name,
        'k8s.node.name': pod.host.name,
        'cloud.region': REGION,
        'cloud.availability_zone': pod.host.zone,
        'telemetry.sdk.language': svc.lang,
      };
      resources.set(key, r);
    }
    return r;
  };

  interface Extra {
    resource?: string;
    error?: string;
    events?: SpanInput['events'];
  }
  const mk = (traceId: string, parent: SpanInput | null, svc: Service, pod: Pod, name: string, kind: SpanKind, startMs: number, durMs: number, attributes: Record<string, unknown>, extra: Extra = {}): SpanInput => {
    const version = shop.versionAt(svc, startMs);
    return {
      traceId,
      spanId: hex(8),
      parentSpanId: parent?.spanId ?? null,
      service: svc.name,
      name,
      resource: extra.resource ?? null,
      kind,
      startUs: Math.round(startMs * 1000),
      durationUs: Math.max(1, Math.round(durMs * 1000)),
      status: extra.error ? 'error' : 'unset',
      statusMessage: extra.error ?? null,
      env: ENV,
      host: pod.host.name,
      version,
      attributes,
      resourceAttributes: resourceOf(svc, pod, version),
      events: extra.events ?? [],
      links: [],
    };
  };
  const podOf = (svc: Service, partition: number) => svc.pods[partition % svc.pods.length]!;
  const kafkaHop = () => clamp(rand.lat(35, 0.6), 8, 400);
  const rabbitHop = () => clamp(rand.lat(25, 0.9), 5, 800);
  /** checkout 2.15.0 publishes the next version of the orders schema. */
  const ordersSchema = (t: number) => (shop.versionAt(S.checkout, t) === '2.15.0' ? 'orders-value:42' : 'orders-value:41');

  /** One order through the pipeline, published at `t0`. */
  function order(t0: number, weight: number): SpanInput[] {
    const m = (t0 - now0) / MINUTE;
    const traceId = hex(16);
    const key = `ord_${rand.hex(14)}`;
    const out: SpanInput[] = [];

    // checkout publishes the order (OpenTelemetry semantic conventions 1.26+).
    const o = orders.next(weight);
    const size = rand.int(700, 1500);
    const s1 = mk(traceId, null, S.checkout, rand.pick(S.checkout.pods), 'send orders', 'producer', t0, clamp(rand.lat(2.2, 0.4), 0.4, 40), {
      'messaging.system': 'kafka',
      'messaging.operation.type': 'send',
      'messaging.operation.name': 'send',
      'messaging.destination.name': 'orders',
      'messaging.destination.partition.id': String(o.partition),
      'messaging.kafka.message.offset': o.offset,
      'messaging.kafka.message.key': key,
      'messaging.client.id': 'checkout-orders-producer',
      'messaging.message.body.size': size,
      'messaging.schema.id': ordersSchema(t0),
      ...KAFKA,
    });
    out.push(s1);

    // payments captures the charge; during the card processor outage some captures hit the deadline.
    const c2 = t0 + kafkaHop();
    const timeout = rand.chance(shop.stripeTimeouts(t0));
    const d2 = timeout ? rand.between(3_000, 3_080) : rand.between(80, 250);
    const pod2 = podOf(S.payments, o.partition);
    const s2 = mk(
      traceId,
      s1,
      S.payments,
      pod2,
      'process orders',
      'consumer',
      c2,
      d2,
      {
        'messaging.system': 'kafka',
        'messaging.operation.type': 'process',
        'messaging.operation.name': 'process',
        'messaging.destination.name': 'orders',
        'messaging.consumer.group.name': 'payments-svc',
        'messaging.destination.partition.id': String(o.partition),
        'messaging.kafka.message.offset': o.offset,
        'messaging.kafka.message.key': key,
        'messaging.message.body.size': size,
        ...KAFKA,
      },
      timeout ? { error: 'rpc error: code = DeadlineExceeded desc = capture deadline exceeded (3s)', events: [exception(c2 + d2 - 1, '*status.Error', 'rpc error: code = DeadlineExceeded desc = context deadline exceeded', CAPTURE_STACK)] } : {},
    );
    out.push(s2);
    if (timeout) return out;

    const t3 = c2 + d2 * rand.between(0.75, 0.9);
    const pc = completed.next(weight);
    const pcSize = rand.int(380, 900);
    const s3 = mk(traceId, s2, S.payments, pod2, 'send payments.completed', 'producer', t3, clamp(rand.lat(1.8, 0.4), 0.3, 30), {
      'messaging.system': 'kafka',
      'messaging.operation.type': 'send',
      'messaging.operation.name': 'send',
      'messaging.destination.name': 'payments.completed',
      'messaging.destination.partition.id': String(pc.partition),
      'messaging.kafka.message.offset': pc.offset,
      'messaging.kafka.message.key': key,
      'messaging.message.body.size': pcSize,
      ...KAFKA,
    });
    out.push(s3);

    // notifications (older OpenTelemetry conventions) queues the receipt email on SQS.
    const c4 = t3 + kafkaHop();
    const d4 = rand.between(15, 40);
    const pod4 = podOf(S.notifications, pc.partition);
    const s4 = mk(traceId, s3, S.notifications, pod4, 'payments.completed process', 'consumer', c4, d4, {
      'messaging.system': 'kafka',
      'messaging.operation': 'process',
      'messaging.destination': 'payments.completed',
      'messaging.destination_kind': 'topic',
      'messaging.kafka.consumer_group': 'notifications',
      'messaging.kafka.partition': pc.partition,
      'messaging.kafka.offset': pc.offset,
      'messaging.kafka.message_key': key,
      'messaging.message_payload_size_bytes': pcSize,
    });
    out.push(s4);
    const t5 = c4 + d4 * rand.between(0.4, 0.7);
    const d5 = clamp(rand.lat(9, 0.3), 3, 80);
    const messageId = randomUUID();
    // The AWS SDK instrumentation names the queue by its URL only.
    const s5 = mk(traceId, s4, S.notifications, pod4, 'email-jobs send', 'producer', t5, d5, {
      'messaging.system': 'aws_sqs',
      'messaging.operation.type': 'send',
      'messaging.url': EMAIL_QUEUE_URL,
      'messaging.message.id': messageId,
      'messaging.message.body.size': rand.int(300, 700),
      'rpc.system': 'aws-api',
      'rpc.service': 'SQS',
      'rpc.method': 'SendMessage',
      'cloud.region': REGION,
      'server.address': 'sqs.us-east-1.amazonaws.com',
    });
    out.push(s5);

    // email-sender: the SMTP relay throttles more and more over the last 40 minutes.
    const f = throttle(m);
    const c6 = t5 + d5 + emailDelayMs(m) * rand.between(0.9, 1.1);
    const smtp = clamp(rand.lat(240 * (1 + 1.5 * f), 0.35), 60, 8_000);
    const failed = rand.chance(0.004 + 0.026 * f);
    const pod6 = rand.pick(S.emailSender.pods);
    const s6 = mk(
      traceId,
      s5,
      S.emailSender,
      pod6,
      'email-jobs process',
      'consumer',
      c6,
      smtp + rand.between(8, 20),
      {
        'messaging.system': 'aws_sqs',
        'messaging.operation.type': 'process',
        'messaging.destination.name': 'email-jobs',
        'messaging.url': EMAIL_QUEUE_URL,
        'messaging.message.id': messageId,
        'rpc.system': 'aws-api',
        'rpc.service': 'SQS',
        'rpc.method': 'ReceiveMessage',
        'cloud.region': REGION,
      },
      failed ? { error: `SMTP ${SMTP_421}` } : {},
    );
    out.push(s6);
    out.push(
      mk(
        traceId,
        s6,
        S.emailSender,
        pod6,
        'SMTP send',
        'client',
        c6 + 4,
        smtp,
        { 'server.address': 'smtp.sendgrid.net', 'server.port': 587, 'peer.service': 'sendgrid-smtp', 'network.protocol.name': 'smtp' },
        failed ? { error: `SMTP ${SMTP_421}`, events: [exception(c6 + 4 + smtp, 'smtplib.SMTPSenderRefused', `(421, b'${SMTP_421.slice(4)}', 'orders@acme.shop')`, SMTP_STACK)] } : {},
      ),
    );

    // search-indexer (Datadog tracer tags): the reindex two hours ago saturated Elasticsearch.
    const c7 = t3 + kafkaHop() + searchDelayS(m) * 1000 * rand.between(0.94, 1.06);
    const bulk = REINDEX(m) ? rand.between(1_500, 4_000) : clamp(rand.lat(45 * shop.searchFactor(t3), 0.35), 8, 900);
    const pod7 = podOf(S.searchIndexer, pc.partition);
    const s7 = mk(
      traceId,
      s3,
      S.searchIndexer,
      pod7,
      'kafka.consume',
      'consumer',
      c7,
      bulk + rand.between(3, 9),
      {
        component: 'kafka',
        'span.kind': 'consumer',
        'messaging.system': 'kafka',
        'kafka.topic': 'payments.completed',
        'kafka.group': 'search-indexer',
        'kafka.partition': pc.partition,
        'kafka.offset': pc.offset,
        'kafka.message_key': key,
      },
      { resource: 'Consume Topic payments.completed' },
    );
    out.push(s7);
    out.push(
      mk(
        traceId,
        s7,
        S.searchIndexer,
        pod7,
        'elasticsearch.query',
        'client',
        c7 + 2,
        bulk,
        {
          component: 'elasticsearch',
          'span.kind': 'client',
          'db.system': 'elasticsearch',
          'peer.service': 'elasticsearch',
          'elasticsearch.method': 'POST',
          'elasticsearch.url': '/products/_bulk',
          'out.host': 'es-data-0.search.internal',
          'network.destination.port': 9200,
        },
        { resource: 'POST /products/_bulk' },
      ),
    );
    return out;
  }

  /** One stock update: inventory publishes on RabbitMQ's default exchange, catalog applies it. */
  function inventory(t0: number): SpanInput[] {
    const traceId = hex(16);
    const size = rand.int(280, 620);
    const r1 = mk(traceId, null, S.inventory, rand.pick(S.inventory.pods), 'publish amq.default', 'producer', t0, clamp(rand.lat(0.9, 0.4), 0.2, 20), {
      'messaging.system': 'rabbitmq',
      'messaging.operation.type': 'send',
      'messaging.operation.name': 'publish',
      'messaging.destination.name': 'amq.default',
      'messaging.rabbitmq.destination.routing_key': 'inventory.updates',
      'messaging.message.body.size': size,
      ...RABBIT,
    });
    const c2 = t0 + rabbitHop();
    const db = clamp(rand.lat(3.5, 0.4), 0.8, 60);
    const pod2 = rand.pick(S.catalog.pods);
    const r2 = mk(traceId, r1, S.catalog, pod2, 'process inventory.updates', 'consumer', c2, db + rand.between(1, 4), {
      'messaging.system': 'rabbitmq',
      'messaging.operation.type': 'process',
      'messaging.operation.name': 'process',
      'messaging.destination.name': 'inventory.updates',
      'messaging.rabbitmq.destination.routing_key': 'inventory.updates',
      'messaging.message.body.size': size,
      ...RABBIT,
    });
    const r3 = mk(traceId, r2, S.catalog, pod2, 'UPDATE shop.products', 'client', c2 + 0.5, db, {
      'db.system': 'postgresql',
      'db.name': 'shop',
      'db.user': 'shop_app',
      'db.statement': 'UPDATE products SET stock = stock + $1, updated_at = now() WHERE sku = $2',
      'db.operation': 'UPDATE',
      'db.sql.table': 'products',
      'server.address': 'pg-primary.shop.internal',
      'server.port': 5432,
    });
    return [r1, r2, r3];
  }

  return { order, inventory, rand };
}

/** ledger → ledger.entries → reporting, as Datadog tracers report it: one-minute pipeline_stats buckets. */
function createDdFeed(rand: Random) {
  const produced = [4_021_130, 3_988_702, 4_054_421];
  const producer = { indexing: ddIndexingFor('go') };
  const consumer = { indexing: ddIndexingFor('java') };
  const bucket = (t: number) => {
    const n = rand.int(40, 80);
    const publish = Array.from({ length: n }, () => clamp(rand.lat(1.2, 0.4), 0.2, 20) / 1000);
    const edge = Array.from({ length: n }, () => clamp(rand.lat(18, 0.5), 3, 400) / 1000);
    const sizes = Array.from({ length: n }, () => rand.int(300, 900));
    for (let p = 0; p < produced.length; p++) produced[p]! += Math.max(0, Math.round(n / produced.length + rand.between(-2, 2)));
    return {
      producer: {
        Start: ns(t),
        Duration: ns(MINUTE),
        Stats: [
          {
            EdgeTags: ['direction:out', 'topic:ledger.entries', 'type:kafka'],
            Hash: DD_HASH.ledger,
            ParentHash: '0',
            PathwayLatency: encodeDdSketch(publish, producer),
            EdgeLatency: encodeDdSketch(publish, producer),
            PayloadSize: encodeDdSketch(sizes, producer),
            TimestampType: 'current',
          },
        ],
        // Datadog reports the last offset written; the next one is one higher.
        Backlogs: produced.map((next, p) => ({ Tags: [`partition:${p}`, 'topic:ledger.entries', 'type:kafka_produce'], Value: next - 1 })),
      },
      consumer: {
        Start: ns(t),
        Duration: ns(MINUTE),
        Stats: [
          {
            EdgeTags: ['direction:in', 'group:reporting', 'topic:ledger.entries', 'type:kafka'],
            Hash: DD_HASH.reporting,
            ParentHash: DD_HASH.ledger,
            PathwayLatency: encodeDdSketch(
              edge.map((e, i) => e + publish[i]!),
              consumer,
            ),
            EdgeLatency: encodeDdSketch(edge, consumer),
            PayloadSize: encodeDdSketch(sizes, consumer),
            TimestampType: 'current',
          },
        ],
        Backlogs: produced.map((next, p) => ({ Tags: ['consumer_group:reporting', `partition:${p}`, 'topic:ledger.entries', 'type:kafka_commit'], Value: next - rand.int(0, 4) })),
      },
    };
  };
  /** Payloads for the minutes in [from, to): the producer first, so the consumer's parent is known. */
  const payloads = (from: number, to: number) => {
    const p: unknown[] = [];
    const c: unknown[] = [];
    for (let t = from; t + MINUTE <= to; t += MINUTE) {
      const b = bucket(t);
      p.push(b.producer);
      c.push(b.consumer);
    }
    return [
      { Env: ENV, Service: 'ledger', Lang: 'go', TracerVersion: '1.72.1', Stats: p },
      { Env: ENV, Service: 'reporting', Lang: 'java', TracerVersion: '1.45.2', Stats: c },
    ];
  };
  return { payloads };
}

/** What collectors report about the queues: SQS (CloudWatch), RabbitMQ and an untraced Kafka group. */
function brokerMetrics(rand: Random, t: number, now0: number): MetricSampleInput[] {
  const m = (t - now0) / MINUTE;
  const waitS = emailDelayMs(m) / 1000;
  const sqs = { queuename: 'email-jobs', region: REGION, env: ENV };
  const out: MetricSampleInput[] = [
    { name: 'aws.sqs.approximate_number_of_messages_visible', kind: 'gauge', timestamp: t, value: Math.max(0, Math.round(4 * load(t) * waitS + rand.between(-1, 3))), tags: sqs, unit: 'message' },
    { name: 'aws.sqs.approximate_age_of_oldest_message', kind: 'gauge', timestamp: t, value: Math.max(0, Math.round(waitS * rand.between(1, 1.15))), tags: sqs, unit: 'second' },
    { name: 'rabbitmq.queue.messages', kind: 'gauge', timestamp: t, value: rand.int(0, 5), tags: { rabbitmq_queue: 'inventory.updates', rabbitmq_vhost: '/', env: ENV }, unit: 'message' },
  ];
  for (let p = 0; p < 6; p++) {
    out.push({ name: 'kafka.consumer_group.lag', kind: 'gauge', timestamp: t, value: rand.int(1, 8), tags: { topic: 'orders', consumer_group: 'fraud-detector', partition: String(p), env: ENV }, unit: 'offset' });
  }
  return out;
}

/** Gives a page created now the times it really had (the API stamps everything "now"). */
async function backdateAlert(ctx: Ctx, id: number, t: { created: number; acknowledged: number; resolved: number }): Promise<void> {
  await ctx.db
    .update(alerts)
    .set({ createdAt: new Date(t.created), lastEventAt: new Date(t.created), updatedAt: new Date(t.resolved), acknowledgedAt: new Date(t.acknowledged), resolvedAt: new Date(t.resolved) })
    .where(eq(alerts.id, id));
  const logs = await ctx.db.select({ id: alertLogs.id, event: alertLogs.event }).from(alertLogs).where(eq(alertLogs.alertId, id)).orderBy(asc(alertLogs.id));
  for (const [i, log] of logs.entries()) {
    const when = log.event === 'acknowledged' ? t.acknowledged : log.event === 'resolved' ? t.resolved : log.event === 'note' ? t.acknowledged + 2 * MINUTE : t.created + i * 1000;
    await ctx.db.update(alertLogs).set({ createdAt: new Date(when) }).where(eq(alertLogs.id, log.id));
  }
  await ctx.db.update(notifications).set({ createdAt: new Date(t.created), scheduledAt: new Date(t.created) }).where(eq(notifications.alertId, id));
}

export async function seedDataStreams(ctx: Ctx, api: DemoApi, opts: DataStreamsSeedOptions = {}): Promise<DataStreamsSeed> {
  const began = Date.now();
  const now0 = began;
  const hours = clamp(opts.hours ?? 6, 0.5, 23);
  const from = now0 - Math.round(hours * 6) * CHUNK;
  const log = opts.log ?? (() => undefined);
  const progress = (msg: string) => {
    if (opts.verbose) log(`  ${msg} (${((Date.now() - began) / 1000).toFixed(1)} s)`);
  };
  const traffic = createTraffic(opts.storyStart ?? now0, now0);
  const { rand } = traffic;

  // ---------------------------------------------------------------- traced history
  // Older chunks only feed metrics and data streams (keep: false); the last hour keeps its spans.
  const late: Array<{ spans: SpanInput[]; weight: number; due: number }> = [];
  const endMs = (s: SpanInput) => (s.startUs + s.durationUs) / 1000;
  let spanCount = 0;
  // The live feed carries on from the last order and inventory sync.
  let lastOrder = now0 - LIVE_TICK;
  let lastInventory = now0 - 2 * LIVE_TICK;
  for (let chunk = from; chunk < now0; chunk += CHUNK) {
    const end = Math.min(now0, chunk + CHUNK);
    const mid = (chunk + end) / 2;
    const dense = chunk >= now0 - DENSE_MINUTES * MINUTE;
    const keep = chunk >= now0 - KEEP_MINUTES * MINUTE;
    const weight = Math.max(1, Math.round((dense ? 80 : 240) * load(mid)));
    const invWeight = Math.max(1, Math.round((dense ? 24 : 72) * load(mid)));
    const main: SpanInput[] = [];
    for (let minute = chunk; minute < end; minute += MINUTE) {
      // Orders keep to whole clock minutes, whatever second the seed starts at: lag charts sample at the end
      // of every minute, and an order whose hops straddled that instant would show its whole weight as lag.
      const wall = Math.floor(minute / MINUTE) * MINUTE;
      for (const at of dense ? [5, 25, 45] : [25]) {
        const t0 = wall + (at + rand.between(-3, 3)) * 1000;
        lastOrder = wall + at * 1000;
        const spans = traffic.order(t0, weight);
        const due = Math.max(...spans.map(endMs));
        if (due <= now0) main.push(...spans);
        else {
          // Emails of the last minute are still waiting in email-jobs: the live feed sends them when done.
          const now = spans.filter((s) => endMs(s) <= now0);
          main.push(...now);
          late.push({ spans: spans.filter((s) => endMs(s) > now0), weight, due });
        }
      }
    }
    const inv: SpanInput[] = [];
    for (let t = chunk + 12_000; t < end - 1_000; t += dense ? 40_000 : 120_000) {
      inv.push(...traffic.inventory(t + rand.between(-2_000, 2_000)));
      lastInventory = t;
    }
    if (main.length) await writeSpans(ctx, main, { keep, weight });
    if (inv.length) await writeSpans(ctx, inv, { keep, weight: invWeight });
    spanCount += main.length + inv.length;
  }
  progress(`${spanCount} spans written`);

  // Link the checkpoints into pathways now rather than in the first minutes of the runtime loop.
  let at = Date.now() + 15_000;
  const totals = { claimed: 0, linked: 0, unlinked: 0 };
  for (let pass = 0; pass < 8; pass++) {
    const r = await processCheckpoints(ctx, { now: at, limit: 6_000 });
    totals.claimed += r.claimed;
    totals.linked += r.linked;
    totals.unlinked += r.unlinked;
    if (!r.claimed) break;
    if (r.waiting > 0 && r.claimed < 6_000) at += 60_000;
  }
  progress(`${totals.claimed} checkpoints processed (${totals.linked} linked, ${totals.unlinked} unlinked)`);

  // ---------------------------------------------------------------- Datadog tracers and broker metrics
  const dd = createDdFeed(rand);
  const ddFrom = Math.floor(from / MINUTE) * MINUTE;
  let ddNext = Math.floor(now0 / MINUTE) * MINUTE;
  for (const payload of dd.payloads(ddFrom, ddNext)) await ingestPipelineStats(ctx, payload, { now: now0 });

  const samples: MetricSampleInput[] = [];
  for (let t = Math.floor(from / MINUTE) * MINUTE; t <= now0; t += MINUTE) samples.push(...brokerMetrics(rand, t, now0));
  await ingestMetrics(ctx, samples, { maxPastMs: (hours + 1) * HOUR, now: now0 });
  await readLagMetrics(ctx, { since: from - MINUTE, until: now0 + MINUTE });
  // data_streams.lag_* gauges for the last two hours (the runtime writes them every minute from now on).
  for (let t = now0 - 2 * HOUR; t <= now0; t += 5 * MINUTE) await emitLagMetrics(ctx, t);
  progress('Datadog stats, broker metrics and lag gauges written');

  // ---------------------------------------------------------------- monitors
  const pathwayOf = async (service: string, destination: string) =>
    (await rows<{ hash: string }>(ctx.db, sql`select hash from dsm_pathways where service = ${service} and direction = 'in' and destination = ${destination} order by hops desc, hash limit 1`))[0]?.hash ?? null;
  const channelIds = opts.channelIds ?? [];
  const svc = opts.services ?? {};
  const created: Record<string, DsmMonitor> = {};
  const monitor = async (key: string, body: Json) => {
    try {
      const { id } = await api<Json>('POST', '/data-streams/monitors', body);
      const [row] = await rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_monitors where id = ${String(id)}::uuid`);
      if (row) created[key] = monitorFrom(row);
    } catch (err) {
      log(`Data streams monitor "${body.name}" was not created: ${errorMessage(err)}`);
    }
  };
  await monitor('lag', {
    name: 'Search indexer consumer lag',
    rule: 'lag_seconds',
    system: 'kafka',
    topic: 'payments.completed',
    group: 'search-indexer',
    env: ENV,
    warning: 60,
    critical: 120,
    serviceId: svc.search ?? null,
    channelIds,
    severity: 'high',
    message: 'search-indexer is behind on payments.completed: new and changed products are missing from search results.\nRunbook: check Elasticsearch bulk latency and pause reindex jobs (https://runbooks.example.com/search-indexer-lag).',
  });
  const emailPathway = await pathwayOf('email-sender', 'email-jobs');
  if (emailPathway) {
    await monitor('email', {
      name: 'Receipt email delivery latency',
      rule: 'e2e_latency',
      pathway: emailPathway,
      env: ENV,
      percentile: 'p95',
      windowMinutes: 5,
      warning: 20_000,
      critical: 120_000,
      channelIds,
      severity: 'warning',
      message: 'Receipts reach customers late: from the order to email-sender picking up the email.',
    });
  }
  const paymentsPathway = await pathwayOf('payments', 'orders');
  if (paymentsPathway) {
    await monitor('payments', {
      name: 'Order to payment capture latency',
      rule: 'e2e_latency',
      pathway: paymentsPathway,
      env: ENV,
      percentile: 'p99',
      windowMinutes: 5,
      warning: 2_000,
      critical: 5_000,
      serviceId: svc.payments ?? null,
      severity: 'high',
      message: 'Orders wait too long for their payment capture.',
    });
  }
  await monitor('stopped', {
    name: 'Email jobs consumer stopped',
    rule: 'consumer_stopped',
    system: 'sqs',
    topic: 'email-jobs',
    env: ENV,
    windowMinutes: 10,
    critical: 1_000,
    channelIds,
    severity: 'critical',
    message: 'Nothing is reading email-jobs while it fills up: is email-sender running?',
  });

  // The lag monitor paged during the reindex: replay it minute by minute to give the page its real times
  // (on whole minutes, between the orders, like the lag charts).
  let paged = false;
  const lag = created.lag;
  if (lag && lag.serviceId) {
    let open: { t: number; ev: Evaluation } | null = null;
    let below: { t: number; ev: Evaluation } | null = null;
    let ok: { t: number; ev: Evaluation } | null = null;
    const base = Math.floor(now0 / MINUTE) * MINUTE;
    for (let t = base - 140 * MINUTE; t <= base - 80 * MINUTE && !ok; t += MINUTE) {
      const ev = await evaluateTarget(ctx, lag, t);
      if (!open) {
        if (ev.state === 'alert') open = { t, ev };
      } else {
        if (!below && ev.state !== 'alert') below = { t, ev };
        if (below && ev.state === 'ok') ok = { t, ev };
      }
    }
    if (open && below) {
      const dedupKey = dsmDedupKey(lag);
      const { alert } = await createAlert(
        ctx,
        {
          serviceId: lag.serviceId,
          summary: `${lag.name}: ${RULE_LABELS[lag.rule].label} on ${targetLabel(lag)}`,
          details: [lag.message, open.ev.detail].filter(Boolean).join('\n'),
          severity: lag.severity,
          source: 'data-streams',
          dedupKey,
          meta: { dsmMonitorId: lag.id, rule: lag.rule, value: open.ev.value, url: '/data-streams/queues/kafka/payments.completed' },
        },
        { via: 'monitor', name: 'Data Streams' },
      );
      await api('POST', `/alerts/${alert.id}/ack`);
      await api('POST', `/alerts/${alert.id}/note`, {
        message: 'A full product reindex is saturating Elasticsearch (bulk requests take 2-4 s). Paused the reindex job; search-indexer is catching up.',
      });
      await resolveServiceAlerts(ctx, lag.serviceId, dedupKey, below.ev.state === 'warn' ? 'Data streams monitor below critical' : 'Data streams monitor recovered');
      await backdateAlert(ctx, alert.id, { created: open.t, acknowledged: open.t + 4 * MINUTE, resolved: below.t });
      const last = ok ?? below;
      await ctx.db.execute(sql`
        update dsm_monitors set state = ${last.ev.state}, acted_state = ${last.ev.state === 'warn' ? 'warn' : 'ok'}, value = ${last.ev.value},
          baseline = ${last.ev.baseline}, detail = ${last.ev.detail}, evaluated_at = ${iso(last.t)}::timestamptz, changed_at = ${iso(last.t)}::timestamptz
        where id = ${lag.id}::uuid`);
      paged = true;
    }
  }

  // Evaluate everything now: the email latency monitor starts warning (and tells the ops channel).
  await evaluateDsmMonitors(ctx, now0);
  const email = created.email;
  if (email) {
    let since = now0;
    for (let t = now0 - 2 * MINUTE; t > now0 - 60 * MINUTE; t -= 2 * MINUTE) {
      const ev = await evaluateTarget(ctx, email, t);
      if (ev.state !== 'warn') break;
      since = t;
    }
    await ctx.db.execute(sql`update dsm_monitors set changed_at = ${iso(since)}::timestamptz where id = ${email.id}::uuid and state = 'warn'`);
  }
  progress(`${Object.keys(created).length} monitors${paged ? ', search-indexer page replayed' : ''}`);

  const [count] = await rows<{ n: unknown }>(ctx.db, sql`select count(distinct pathway) as n from dsm_stats where env = ${ENV}`);

  // ---------------------------------------------------------------- live feed
  // An order every 20 s and an inventory sync every 40 s from where the seed stopped: the first step sends
  // the ones due while the rest of the demo started (up to half an hour), so no chart dips there.
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  let warned = false;
  let nextOrder = lastOrder + LIVE_TICK;
  let nextInventory = lastInventory + 2 * LIVE_TICK;
  let metricsAt = now0;
  const step = async () => {
    const now = Date.now();
    const ready = new Map<number, SpanInput[]>();
    const add = (weight: number, spans: SpanInput[]) => ready.set(weight, [...(ready.get(weight) ?? []), ...spans]);
    for (nextOrder = Math.max(nextOrder, now - 30 * MINUTE); nextOrder <= now - 1_500; nextOrder += LIVE_TICK) {
      const weight = Math.max(1, Math.round(80 * load(nextOrder)));
      const spans = traffic.order(nextOrder, weight);
      add(weight, spans.filter((s) => endMs(s) <= now));
      const rest = spans.filter((s) => endMs(s) > now);
      if (rest.length) late.push({ spans: rest, weight, due: Math.max(...rest.map(endMs)) });
    }
    for (nextInventory = Math.max(nextInventory, now - 30 * MINUTE); nextInventory <= now - 2_000; nextInventory += 2 * LIVE_TICK) {
      add(Math.max(1, Math.round(24 * load(nextInventory))), traffic.inventory(nextInventory));
    }
    for (let i = late.length - 1; i >= 0; i--) {
      if (late[i]!.due > now) continue;
      add(late[i]!.weight, late[i]!.spans);
      late.splice(i, 1);
    }
    for (const [w, list] of ready) if (list.length) await writeSpans(ctx, list, { keep: true, weight: w });
    const metrics: MetricSampleInput[] = [];
    for (let t = Math.max(metricsAt, now - 30 * MINUTE) + MINUTE; t < now; t += MINUTE) metrics.push(...brokerMetrics(rand, t, now0));
    metrics.push(...brokerMetrics(rand, now, now0));
    metricsAt = now;
    await ingestMetrics(ctx, metrics, { now });
    if (ddNext + MINUTE <= now) {
      const to = Math.floor(now / MINUTE) * MINUTE;
      for (const payload of dd.payloads(ddNext, to)) await ingestPipelineStats(ctx, payload, { now });
      ddNext = to;
    }
  };

  progress('done');
  return {
    lines: [
      `Data streams: ${Number(count?.n ?? 0)} pathways over Kafka, SQS and RabbitMQ; search-indexer paged during a reindex, email-sender falling behind now (/data-streams)`,
    ],
    start() {
      if (timer) return;
      const run = () => {
        if (running) return;
        running = step()
          .catch((err: unknown) => {
            if (!warned) log(`Data streams live feed failed: ${errorMessage(err)}`);
            warned = true;
          })
          .finally(() => {
            running = null;
          });
      };
      timer = setInterval(run, LIVE_TICK);
      timer.unref();
      run();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
  };
}

export const seed: DemoSeed = async (kit) =>
  seedDataStreams(kit.ctx, kit.api, {
    services: kit.story.services,
    channelIds: [kit.story.opsChannelId],
    storyStart: kit.start,
    log: kit.log,
  });
