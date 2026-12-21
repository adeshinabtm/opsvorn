/**
 * Data streams model: checkpoint nodes, pathway hashing and messaging system names.
 *
 * A node is one side of a queue in one service: (service, direction, system, destination, group). A
 * pathway is the chain of nodes a message went through; its hash is FNV-1a 64 over the parent pathway's
 * hash and the node, so the same topology always gets the same hash. Environments are kept apart in the
 * stats (env column), not in the hash.
 */

export type Direction = 'in' | 'out';

export interface DsmNode {
  service: string;
  direction: Direction;
  system: string;
  destination: string;
  group: string;
}

const LIMB = 0xffff;

/** FNV-1a 64-bit as 16 hex characters (four 16-bit limbs; no BigInt on the hot path). */
export function fnv64(input: string): string {
  let h0 = 0x2325;
  let h1 = 0x8422;
  let h2 = 0x9ce4;
  let h3 = 0xcbf2;
  const bytes = Buffer.from(input, 'utf8');
  for (let i = 0; i < bytes.length; i++) {
    h0 ^= bytes[i]!;
    // × 0x100000001b3 = 2^40 + 0x1b3
    const t0 = h0 * 0x1b3;
    const t1 = h1 * 0x1b3;
    const t2 = h2 * 0x1b3 + (h0 << 8);
    const t3 = h3 * 0x1b3 + (h1 << 8);
    let c = t0;
    h0 = c & LIMB;
    c = t1 + (c >>> 16);
    h1 = c & LIMB;
    c = t2 + (c >>> 16);
    h2 = c & LIMB;
    h3 = (t3 + (c >>> 16)) & LIMB;
  }
  const hex = (n: number) => n.toString(16).padStart(4, '0');
  return hex(h3) + hex(h2) + hex(h1) + hex(h0);
}

export function nodeKey(n: DsmNode): string {
  return `${n.service}|${n.direction}|${n.system}|${n.destination}|${n.group}`;
}

export function nodeHash(n: DsmNode): string {
  return fnv64(nodeKey(n));
}

export function pathwayHash(parent: string, n: DsmNode): string {
  return fnv64(`${parent}>${nodeKey(n)}`);
}

const SYSTEM_ALIASES: Record<string, string> = {
  kafka: 'kafka',
  apache_kafka: 'kafka',
  confluent_kafka: 'kafka',
  kafkajs: 'kafka',
  rabbitmq: 'rabbitmq',
  amqp: 'rabbitmq',
  amqplib: 'rabbitmq',
  aws_sqs: 'sqs',
  sqs: 'sqs',
  amazon_sqs: 'sqs',
  aws_sns: 'sns',
  sns: 'sns',
  amazon_sns: 'sns',
  aws_kinesis: 'kinesis',
  kinesis: 'kinesis',
  aws_eventbridge: 'eventbridge',
  eventbridge: 'eventbridge',
  gcp_pubsub: 'pubsub',
  google_pubsub: 'pubsub',
  google_cloud_pubsub: 'pubsub',
  pubsub: 'pubsub',
  servicebus: 'servicebus',
  azure_servicebus: 'servicebus',
  azureservicebus: 'servicebus',
  eventhubs: 'eventhubs',
  azure_eventhubs: 'eventhubs',
  eventhub: 'eventhubs',
  nats: 'nats',
  jetstream: 'nats',
  redis: 'redis',
  redis_streams: 'redis',
  pulsar: 'pulsar',
  activemq: 'activemq',
  artemis: 'activemq',
  jms: 'jms',
  rocketmq: 'rocketmq',
  ibmmq: 'ibmmq',
  ibm_mq: 'ibmmq',
  mqtt: 'mqtt',
  zeromq: 'zeromq',
  celery: 'celery',
  sidekiq: 'sidekiq',
  bullmq: 'bullmq',
};

export function normalizeSystem(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return SYSTEM_ALIASES[s] ?? (s.slice(0, 32) || 'unknown');
}

export const SYSTEM_LABELS: Record<string, string> = {
  kafka: 'Kafka',
  rabbitmq: 'RabbitMQ',
  sqs: 'Amazon SQS',
  sns: 'Amazon SNS',
  kinesis: 'Amazon Kinesis',
  eventbridge: 'Amazon EventBridge',
  pubsub: 'Google Pub/Sub',
  servicebus: 'Azure Service Bus',
  eventhubs: 'Azure Event Hubs',
  nats: 'NATS',
  redis: 'Redis Streams',
  pulsar: 'Apache Pulsar',
  activemq: 'ActiveMQ',
  jms: 'JMS',
  rocketmq: 'RocketMQ',
  ibmmq: 'IBM MQ',
  mqtt: 'MQTT',
};

/** Systems whose consumers commit offsets per partition (lag in offsets is meaningful). */
export const OFFSET_SYSTEMS = new Set(['kafka', 'eventhubs', 'pulsar', 'kinesis', 'redis']);

/** Queue identity used by lag, monitors and the map: "system/destination". */
export function queueKey(system: string, destination: string): string {
  return `${system}/${destination}`;
}
