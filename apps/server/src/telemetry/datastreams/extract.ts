/**
 * Messaging checkpoint extraction from spans (OpenTelemetry semantic conventions, old and new, plus the
 * tags Datadog tracers put on Kafka, RabbitMQ, SQS and SNS spans). See docs/data-streams.md.
 */
import { attr, type NormalizedSpan } from '../traces/derive';
import { normalizeSystem, type Direction } from './model';

export interface ExtractedCheckpoint {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  env: string;
  direction: Direction;
  system: string;
  destination: string;
  group: string;
  partition: number | null;
  offset: number | null;
  payloadBytes: number | null;
  startUs: number;
  durationMs: number;
  error: boolean;
  messages: number;
  links: { t: string; s: string }[];
  schemaId: string | null;
  schemaName: string | null;
  messageKey: string | null;
  operation: string | null;
}

const MAX_TEXT = 200;

function clean(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') return null;
  // eslint-disable-next-line no-control-regex
  const s = String(v).replace(/[\u0000-\u001f]/g, '').trim();
  return s ? s.slice(0, MAX_TEXT) : null;
}

function str(a: Record<string, unknown>, ...keys: string[]): string | null {
  return clean(attr(a, ...keys));
}

function int(a: Record<string, unknown>, ...keys: string[]): number | null {
  const v = attr(a, ...keys);
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isSafeInteger(n) ? n : Number.isFinite(n) && Math.abs(n) < Number.MAX_SAFE_INTEGER ? Math.trunc(n) : null;
}

function lastSegment(v: string | null, sep: RegExp): string | null {
  if (!v) return null;
  const parts = v.split(sep).filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : null;
}

/** Cheap pre-check run on every span of every batch: does this span look like messaging at all? */
export function maybeMessaging(span: NormalizedSpan): boolean {
  if (span.kind === 'producer' || span.kind === 'consumer') return true;
  const a = span.attributes;
  return (
    a['messaging.system'] != null ||
    a.messaging != null ||
    a['kafka.topic'] != null ||
    a['amqp.command'] != null ||
    a['amqp.exchange'] != null ||
    a['amqp.queue'] != null ||
    a.queuename != null ||
    a.topicname != null ||
    a['aws.sqs.queue_name'] != null ||
    a['aws.sns.topic_arn'] != null ||
    a['aws.service'] != null ||
    a.aws_service != null
  );
}

function systemOf(span: NormalizedSpan, a: Record<string, unknown>): string | null {
  const explicit = str(a, 'messaging.system');
  if (explicit) return normalizeSystem(explicit);
  const name = span.name.toLowerCase();
  const component = (str(a, 'component') ?? '').toLowerCase();
  if (a['kafka.topic'] != null || a['messaging.kafka.topic'] != null || name.startsWith('kafka.') || component.includes('kafka')) return 'kafka';
  if (a['amqp.command'] != null || a['amqp.exchange'] != null || a['amqp.queue'] != null || name.startsWith('amqp.') || component.includes('amqp') || component.includes('rabbitmq')) return 'rabbitmq';
  const aws = (str(a, 'aws.service', 'aws_service', 'rpc.service') ?? '').toLowerCase();
  if (aws === 'sqs' || a.queuename != null || a['aws.sqs.queue_name'] != null) return 'sqs';
  if (aws === 'sns' || a.topicname != null || a['aws.sns.topic_arn'] != null) return 'sns';
  if (aws === 'kinesis') return 'kinesis';
  if (aws === 'eventbridge' || aws === 'events') return 'eventbridge';
  if (component.includes('pubsub')) return 'pubsub';
  if (component.includes('servicebus')) return 'servicebus';
  if (component.includes('nats')) return 'nats';
  return null;
}

const OUT_OPS = new Set(['publish', 'create', 'send', 'produce', 'sendmessage', 'sendmessagebatch', 'publishbatch', 'putrecord', 'putrecords', 'putevents', 'basic.publish']);
const IN_OPS = new Set(['receive', 'process', 'deliver', 'consume', 'receivemessage', 'basic.deliver', 'basic.get', 'getrecords']);

function directionOf(span: NormalizedSpan, a: Record<string, unknown>): Direction | 'skip' | null {
  const op = (str(a, 'messaging.operation.type', 'messaging.operation', 'messaging.operation.name') ?? '').toLowerCase();
  if (op === 'settle' || op === 'ack' || op === 'nack') return 'skip';
  if (span.kind === 'producer') return 'out';
  if (span.kind === 'consumer') return 'in';
  if (OUT_OPS.has(op)) return 'out';
  if (IN_OPS.has(op)) return 'in';
  const cmd = (str(a, 'amqp.command', 'aws.operation', 'aws_operation', 'aws.operation_name', 'rpc.method') ?? '').toLowerCase();
  if (cmd === 'basic.consume') return 'skip';
  if (OUT_OPS.has(cmd)) return 'out';
  if (IN_OPS.has(cmd)) return 'in';
  const name = span.name.toLowerCase();
  if (name === 'kafka.produce' || name.endsWith('.produce') || name.startsWith('publish ') || name.startsWith('send ')) return 'out';
  if (name === 'kafka.consume' || name.endsWith('.consume') || name.startsWith('process ') || name.startsWith('receive ')) return 'in';
  return null;
}

function isDefaultExchange(x: string | null): boolean {
  return !x || x === 'amq.default' || x === '(default)' || x === '<default>' || x === 'default';
}

function destinationOf(span: NormalizedSpan, a: Record<string, unknown>, system: string, direction: Direction): string | null {
  if (system === 'rabbitmq') {
    const routingKey = str(a, 'messaging.rabbitmq.destination.routing_key', 'messaging.rabbitmq.routing_key', 'amqp.routing_key', 'amqp.routingKey', 'rabbitmq.routing_key');
    if (direction === 'out') {
      const exchange = str(a, 'amqp.exchange', 'messaging.rabbitmq.exchange', 'rabbitmq.exchange') ?? str(a, 'messaging.destination.name', 'messaging.destination');
      if (exchange && !isDefaultExchange(exchange) && !exchange.includes(':')) return exchange;
      if (exchange?.includes(':')) return exchange.split(':')[0] || routingKey;
      return routingKey;
    }
    const queue = str(a, 'amqp.queue', 'messaging.rabbitmq.queue', 'rabbitmq.queue', 'messaging.source.name');
    if (queue) return queue;
    const dest = str(a, 'messaging.destination.name', 'messaging.destination');
    if (dest?.includes(':')) return lastSegment(dest, /:/);
    return routingKey ?? dest;
  }
  if (system === 'sqs') {
    return (
      str(a, 'aws.sqs.queue_name', 'queuename', 'aws.queue.name', 'messaging.destination.name', 'messaging.destination') ??
      lastSegment(str(a, 'aws.sqs.queue_url', 'queue_url', 'messaging.url', 'aws.queue.url'), /\//)
    );
  }
  if (system === 'sns') {
    return (
      str(a, 'topicname', 'aws.sns.topic_name', 'messaging.destination.name', 'messaging.destination') ??
      lastSegment(str(a, 'aws.sns.topic_arn', 'topic_arn', 'targetname', 'aws.sns.target_arn'), /:/)
    );
  }
  if (system === 'kinesis') return str(a, 'streamname', 'aws.kinesis.stream_name', 'messaging.destination.name', 'aws.stream.name');
  const dest =
    str(
      a,
      'messaging.destination.name',
      'messaging.destination',
      'messaging.kafka.topic',
      'kafka.topic',
      'messaging.source.name',
      'messaging.destination.template',
      'messaging.gcp_pubsub.subscription',
      'messaging.servicebus.destination.subscription_name',
      'topic',
      'queue',
    ) ?? null;
  if (dest) return dest;
  if (span.peerService?.includes(':')) return span.peerService.slice(span.peerService.indexOf(':') + 1) || null;
  return null;
}

function groupOf(a: Record<string, unknown>, system: string, direction: Direction): string {
  if (direction !== 'in') return '';
  const g = str(
    a,
    'messaging.consumer.group.name',
    'messaging.kafka.consumer.group',
    'messaging.kafka.consumer_group',
    'kafka.group',
    'kafka.group_id',
    'kafka.consumer_group',
    'messaging.eventhubs.consumer.group',
    'messaging.destination.subscription.name',
    'messaging.gcp_pubsub.subscription',
    'messaging.servicebus.destination.subscription_name',
  );
  if (g) return g;
  return system === 'pubsub' ? str(a, 'messaging.source.name') ?? '' : '';
}

function payloadOf(a: Record<string, unknown>): number | null {
  const v = attr(a, 'messaging.message.body.size', 'messaging.message_payload_size_bytes', 'messaging.message.payload_size_bytes', 'messaging.message.envelope.size', 'message.size', 'kafka.message.size');
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 && n < 1e12 ? n : null;
}

/** Returns the messaging checkpoint a span records, or null when it is not a produce or consume. */
export function extractCheckpoint(span: NormalizedSpan): ExtractedCheckpoint | null {
  const a = span.attributes;
  const system = systemOf(span, a);
  if (!system && span.kind !== 'producer' && span.kind !== 'consumer') return null;
  const direction = directionOf(span, a);
  if (!direction || direction === 'skip') return null;
  const sys = system ?? (span.peerService?.includes(':') ? normalizeSystem(span.peerService.split(':')[0]!) : null);
  if (!sys) return null;
  const destination = destinationOf(span, a, sys, direction);
  if (!destination) return null;
  const batch = int(a, 'messaging.batch.message_count', 'messaging.batch_message_count');
  const links: { t: string; s: string }[] = [];
  if (direction === 'in') {
    const seen = new Set<string>();
    for (const l of span.links) {
      if (l.traceId === span.traceId && l.spanId === span.parentSpanId) continue;
      const k = `${l.traceId}:${l.spanId}`;
      if (seen.has(k) || links.length >= 1000) continue;
      seen.add(k);
      links.push({ t: l.traceId, s: l.spanId });
    }
  }
  const partition = int(a, 'messaging.destination.partition.id', 'messaging.kafka.destination.partition', 'messaging.kafka.partition', 'kafka.partition', 'messaging.kafka.source.partition', 'partition');
  const offset = int(a, 'messaging.kafka.message.offset', 'messaging.kafka.offset', 'kafka.offset', 'kafka.message_offset', 'messaging.kafka.message_offset');
  const messages = links.length ? links.length : batch && batch > 0 ? Math.min(batch, 1_000_000) : 1;
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    service: span.service,
    env: span.env ?? '',
    direction,
    system: sys,
    destination,
    group: groupOf(a, sys, direction),
    partition: partition !== null && partition >= -1 && partition < 2 ** 31 ? partition : null,
    offset: offset !== null && offset >= 0 ? offset : null,
    payloadBytes: payloadOf(a),
    startUs: span.startUs,
    durationMs: span.durationMs,
    error: span.status === 'error',
    messages,
    links,
    schemaId: str(a, 'messaging.schema.id', 'schema.id', 'dsm.schema.id', 'messaging.message.schema.id', 'schema_id'),
    schemaName: str(a, 'messaging.schema.name', 'schema.name', 'dsm.schema.name', 'schema_name'),
    messageKey: str(a, 'messaging.kafka.message.key', 'messaging.kafka.message_key', 'kafka.message.key', 'messaging.message.id', 'messaging.message_id'),
    operation: str(a, 'messaging.operation.type', 'messaging.operation', 'messaging.operation.name'),
  };
}
