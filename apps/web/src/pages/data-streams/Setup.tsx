import { Activity, BellRing, Database, Gauge, Waypoints } from 'lucide-react';
import { useState } from 'react';
import { CodeBlock, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, TD, TH, THead, TR, Table, Tabs } from '../../components/data';
import { Badge } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useDsmSetup } from './api';
import { KafkaClusters } from './KafkaClusters';
import { DsmNav, SystemBadge, useDsmLink } from './util';

const ORIGIN = typeof window === 'undefined' ? 'https://opsvorn.example.com' : window.location.origin;

const INSTRUMENTATION: Array<[string, string]> = [
  ['Java', 'OpenTelemetry Java agent (kafka-clients, Spring Kafka, RabbitMQ, JMS, AWS SDK SQS/SNS)'],
  ['Python', 'opentelemetry-instrumentation-kafka-python / confluent-kafka / pika / aio-pika / botocore'],
  ['Node.js', '@opentelemetry/instrumentation-kafkajs / amqplib / aws-sdk'],
  ['Go', 'otelsarama, franz-go kotel, confluent-kafka-go contrib'],
  ['.NET', 'Confluent.Kafka diagnostics, RabbitMQ.Client, AWSSDK instrumentation'],
  ['Ruby', 'opentelemetry-instrumentation-rdkafka / ruby_kafka / bunny / aws_sdk'],
];

const ATTRIBUTES: Array<[string, string]> = [
  ['System', 'messaging.system (kafka, rabbitmq, aws_sqs, aws_sns, kinesis, gcp_pubsub, servicebus, eventhubs, nats, pulsar, redis…)'],
  ['Produce or consume', 'span kind producer / consumer, or messaging.operation(.type) publish, send, create, receive, process'],
  ['Queue or topic', 'messaging.destination.name (RabbitMQ: exchange on publish, queue on consume), kafka.topic, queuename, topicname, streamname'],
  ['Consumer group', 'messaging.consumer.group.name, messaging.kafka.consumer.group, kafka.group, subscription names'],
  ['Partition and offset', 'messaging.destination.partition.id, messaging.kafka.message.offset (used for lag in seconds)'],
  ['Payload and batch', 'messaging.message.body.size, messaging.batch.message_count'],
  ['Batch consumers', 'span links from the consume span to each message\u2019s producer span'],
];

const DD_ENV = `# Datadog tracers (any language): turn on Data Streams Monitoring
DD_DATA_STREAMS_ENABLED=true
DD_SERVICE=payments
DD_ENV=production
# Send to Opsvorn's Datadog Agent-compatible receiver instead of a Datadog Agent
DD_TRACE_AGENT_URL=${ORIGIN}`;

const BACKLOG = `curl -X POST "${ORIGIN}/api/v1/data-streams/backlog" \\
  -H "X-Opsvorn-Key: <YOUR_INGEST_KEY>" -H "content-type: application/json" \\
  -d '{"points":[
    {"system":"kafka","topic":"orders","partition":0,"kind":"produce","value":184220},
    {"system":"kafka","topic":"orders","group":"payments-svc","partition":0,"kind":"commit","value":183990},
    {"system":"sqs","topic":"email-jobs","kind":"depth","value":42}
  ]}'`;

const PIPELINE = `curl -X POST "${ORIGIN}/api/v1/data-streams/pipeline-stats" \\
  -H "DD-API-KEY: <YOUR_INGEST_KEY>" -H "content-type: application/json" \\
  -d '{"Env":"production","Service":"payments","Lang":"java","Stats":[{"Start":'"$(date +%s)"'000000000,"Duration":10000000000,
       "Stats":[{"EdgeTags":["direction:in","topic:orders","type:kafka","group:payments-svc"],
                 "Hash":"5287612431542170124","ParentHash":"0","PathwayLatency":"<base64 DDSketch>","EdgeLatency":"<base64 DDSketch>"}],
       "Backlogs":[{"Tags":["type:kafka_commit","consumer_group:payments-svc","topic:orders","partition:0"],"Value":183990}]}]}'`;

type Tab = 'traces' | 'datadog' | 'lag';

export default function Setup() {
  useDocumentTitle('Setup · Data streams');
  const link = useDsmLink();
  const q = useDsmSetup();
  const [tab, setTab] = useState<Tab>('traces');
  const d = q.data;

  return (
    <>
      <PageHeader
        title="Set up Data Streams Monitoring"
        description="Opsvorn builds pathways, latency and lag from messaging spans, compatible pipeline stats, and consumer lag metrics."
        className="mb-4"
      />
      <DsmNav />
      {q.isLoading ? (
        <LoadingState label="Checking data streams status…" />
      ) : q.error || !d ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-5">
            <Stat
              icon={<Activity />}
              label="Messaging spans (last hour)"
              value={formatNumber(d.checkpoints.lastHour)}
              sub={d.checkpoints.lastHour ? `${formatNumber(d.checkpoints.linked)} linked to a producer · ${formatNumber(d.checkpoints.pending)} waiting` : 'none yet'}
              tone={d.checkpoints.lastHour ? 'emerald' : 'neutral'}
            />
            <Stat
              icon={<Waypoints />}
              label="Pathways"
              value={formatNumber(d.pathways.total)}
              sub={Object.entries(d.pathways.bySource)
                .map(([k, v]) => `${k === 'spans' ? 'traces' : k === 'dd' ? 'compatible' : 'both'} ${formatNumber(v)}`)
                .join(' · ') || 'none yet'}
              to={link('/data-streams/pathways')}
            />
            <Stat
              icon={<Database />}
              label="Compatible pipeline stats"
              value={d.datadog.lastStats ? <RelativeTime value={new Date(d.datadog.lastStats).toISOString()} /> : 'Not received'}
              sub={d.datadog.hashes ? `${formatNumber(d.datadog.hashes)} pathway hashes · ${formatNumber(d.datadog.pending)} pending` : 'no pipeline stats yet'}
              tone={d.datadog.lastStats ? 'emerald' : 'neutral'}
            />
            <Stat
              icon={<Gauge />}
              label="Lag sources"
              value={d.backlog.length ? formatNumber(d.backlog.reduce((s, b) => s + b.queues, 0)) : '0'}
              sub={d.backlog.length ? d.backlog.map((b) => `${b.source} ${b.queues}`).join(' · ') : 'no offsets, depth or lag metrics yet'}
            />
            <Stat icon={<BellRing />} label="Monitors" value={formatNumber(d.monitors)} to={link('/data-streams/monitors')} />
          </div>

          {d.systems.length > 0 && (
            <SectionCard title="Messaging systems seen" bodyClassName="p-0">
              <Table>
                <THead>
                  <TH>System</TH>
                  <TH className="text-right">Pathways</TH>
                  <TH>Last message</TH>
                </THead>
                <tbody>
                  {d.systems.map((s) => (
                    <TR key={s.system}>
                      <TD>
                        <SystemBadge system={s.system} />
                      </TD>
                      <TD className="tabular text-right">{formatNumber(s.pathways)}</TD>
                      <TD className="text-xs text-zinc-400">
                        <RelativeTime value={new Date(s.lastSeen).toISOString()} />
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </SectionCard>
          )}

          <SectionCard title="Send data" bodyClassName="p-0">
            <Tabs<Tab>
              className="px-4"
              value={tab}
              onChange={setTab}
              tabs={[
                { value: 'traces', label: 'From traces (zero config)' },
                { value: 'datadog', label: 'Datadog DSM' },
                { value: 'lag', label: 'Consumer lag' },
              ]}
            />
            <div className="space-y-4 p-4 text-[13px] leading-relaxed text-zinc-300">
              {tab === 'traces' && (
                <>
                  <p>
                    Send OpenTelemetry traces from your producers and consumers, or use a compatible tracer (Zipkin or Jaeger). Every producer and consumer span becomes a checkpoint; a consumer span is linked
                    to the producer span that sent its message through its parent or its span links, so pathways, time in queue and end-to-end latency need no extra code. Consumers on Kafka
                    report offsets, which also gives consumer lag.
                  </p>
                  <Table>
                    <THead>
                      <TH>Language</TH>
                      <TH>Instrumentation</TH>
                    </THead>
                    <tbody>
                      {INSTRUMENTATION.map(([lang, lib]) => (
                        <TR key={lang}>
                          <TD className="text-zinc-100">{lang}</TD>
                          <TD className="text-xs text-zinc-400">{lib}</TD>
                        </TR>
                      ))}
                    </tbody>
                  </Table>
                  <p className="text-zinc-400">Opsvorn reads these OpenTelemetry span attributes (both old and new names):</p>
                  <Table>
                    <THead>
                      <TH>Field</TH>
                      <TH>Attributes</TH>
                    </THead>
                    <tbody>
                      {ATTRIBUTES.map(([k, v]) => (
                        <TR key={k}>
                          <TD className="whitespace-nowrap text-zinc-100">{k}</TD>
                          <TD className="font-mono text-[11px] text-zinc-400">{v}</TD>
                        </TR>
                      ))}
                    </tbody>
                  </Table>
                  <p className="text-xs text-zinc-500">
                    Tip: trace context must survive the hop. OpenTelemetry instrumentations inject it into message headers automatically; for custom clients, inject{' '}
                    <code className="text-zinc-300">traceparent</code> into the headers on publish and extract it (as the parent or a span link) on consume.
                  </p>
                </>
              )}
              {tab === 'datadog' && (
                <>
                  <p>
                    Services instrumented with a Datadog tracer can keep using Data Streams Monitoring as is. With DSM enabled, the tracer sends pipeline stats (pathway hashes, edge and end-to-end
                    latency sketches, and Kafka offsets) to its agent; point it at Opsvorn&apos;s Datadog Agent-compatible receiver and Opsvorn maps them onto the same pathways as traced services.
                    Services that report both are not double counted.
                  </p>
                  <p className="text-zinc-400">
                    Compatible tracer packages are <code>dd-java-agent</code>, <code>ddtrace</code> (Python and Ruby), <code>dd-trace</code> (Node.js), <code>dd-trace-go</code> and{' '}
                    <code>dd-trace-dotnet</code>. The <code>component</code> and <code>aws.service</code> tags also identify messaging systems.
                  </p>
                  <CodeBlock label="Environment" code={DD_ENV} />
                  <p className="text-zinc-400">
                    Anything that can produce the same stats can also post them as JSON (hashes as decimal strings, sketches as base64 DDSketch protobuf) with an ingest key:
                  </p>
                  <CodeBlock label="POST /api/v1/data-streams/pipeline-stats" code={PIPELINE} />
                </>
              )}
              {tab === 'lag' && (
                <>
                  <p>
                    Lag in messages is the newest produced offset minus the committed offset. Lag in seconds is how long ago the oldest unconsumed message was produced, interpolated from the
                    produce timeline. Opsvorn collects offsets, depths and lag from these sources and uses the best available per consumer group:
                  </p>
                  <ul className="list-disc space-y-1 pl-5">
                    <li>
                      <span className="text-zinc-100">Traces and compatible pipeline stats:</span> produce and commit offsets from spans and tracer backlogs (no setup).
                    </li>
                    <li>
                      <span className="text-zinc-100">Metrics you already collect</span> (OpenTelemetry, Prometheus exporters, CloudWatch or a compatible agent):{' '}
                      {d.lagMetrics.map((m, i) => (
                        <span key={m}>
                          {i > 0 && ', '}
                          <code className="text-[11px] text-zinc-300">{m}</code>
                        </span>
                      ))}
                      .
                    </li>
                    <li>
                      <span className="text-zinc-100">Kafka clusters:</span> Opsvorn polls the brokers for latest and committed offsets (add a cluster below).
                    </li>
                    <li>
                      <span className="text-zinc-100">Your own poller:</span> post offsets, lag, depth or the age of the oldest message.
                    </li>
                  </ul>
                  <CodeBlock label="POST /api/v1/data-streams/backlog" code={BACKLOG} />
                  <p className="text-xs text-zinc-500">
                    <Badge tone="neutral">kind</Badge> is one of <code>produce</code> (log end offset), <code>commit</code> (a group&apos;s committed offset), <code>lag</code> (messages),{' '}
                    <code>depth</code> (messages in a queue) or <code>age</code> (seconds). Authenticate with an ingest key in <code>X-Opsvorn-Key</code>, <code>DD-API-KEY</code> or{' '}
                    <code>Authorization: Bearer</code>.
                  </p>
                </>
              )}
            </div>
          </SectionCard>

          <KafkaClusters />
        </div>
      )}
    </>
  );
}
