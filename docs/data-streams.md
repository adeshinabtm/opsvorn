# Data Streams Monitoring

Data Streams Monitoring (DSM) follows messages through Kafka, RabbitMQ, SQS, SNS, Kinesis, Pub/Sub, Service
Bus, NATS and other queues. It shows:

- the **pathways** messages take from service to service;
- **end-to-end latency** from the first producer, and the latency of every hop;
- **throughput**, error rates and payload sizes per hop;
- **consumer lag**, in messages (offsets) and in seconds, with drain time and trend.

DSM monitors page your on-call service when latency or lag goes over a threshold, throughput drops, or a
consumer stops.

DSM needs **no extra instrumentation**. Opsvorn derives pathways from the producer and consumer spans that
OpenTelemetry and Datadog tracers already record. Datadog tracers running with
`DD_DATA_STREAMS_ENABLED=true` can also send their own pipeline stats. Lag and queue-depth metrics that
collectors already send (Kafka exporters, CloudWatch SQS metrics, the RabbitMQ Prometheus plugin) fill in
lag for services that are not traced. Opsvorn can also poll Kafka clusters for offsets itself.

| Where | What |
| --- | --- |
| `apps/server/src/telemetry/datastreams/` | Extraction, linking, sketches, lag, Datadog mapping, monitors, read models, loops |
| `apps/server/src/telemetry/traces/store.ts` | The `writeSpans` hook (`prepareDataStreams`) that records messaging checkpoints |
| `apps/server/src/telemetry/datastreams/kafka.ts`, `kafka-poller.ts` | The Kafka offsets client and the `dsm.kafka` loop |
| `apps/server/src/api/datastreams.ts` | REST API under `/api/v1/data-streams` |
| `apps/web/src/pages/data-streams/` | The UI under `/data-streams`: map, pathways, queues, monitors and setup |
| `apps/server/scripts/demo-dsm.ts`, `scripts/dev-dsm.ts` | Demo seed (part of `pnpm demo`) and a standalone dev server |
| `apps/server/test/dsm*.test.ts`, `test/dsm-fake-kafka.ts` | Tests, and the fake Kafka brokers they and the dev server use |

```mermaid
flowchart LR
  T[OTLP / Zipkin / Datadog traces] --> WS[writeSpans]
  WS -->|hook.ts: extract.ts| CP[(dsm_checkpoints)]
  P[dsm.process loop] --> CP
  P --> PW[(dsm_pathways)]
  P --> ST[(dsm_stats<br>minute + hour sketches)]
  P --> BL[(dsm_backlog<br>offsets, lag, depth, age)]
  P --> SC[(dsm_schemas<br>dsm_message_samples)]
  DD[Datadog tracers<br>/v0.1/pipeline_stats] --> PS[ingestPipelineStats]
  J[JSON intake<br>/api/v1/data-streams/*] --> PS
  J --> BL
  PS --> PW
  PS --> ST
  PS --> BL
  PS --> PE[(dsm_dd_pending)]
  LM[Lag and depth metrics] -->|dsm.lag-metrics| BL
  K[Kafka brokers] -->|dsm.kafka| BL
  ST -->|data_streams.* deltas| M[(metrics)]
  BL -->|dsm.metrics gauges| M
  MON[dsm.monitors] --> ST
  MON --> BL
  MON -->|createAlert / notifyChannels| PG[On-call and channels]
  API["/api/v1/data-streams"] --> PW
  API --> ST
  API --> BL
```

## Concepts

- A **checkpoint** is one produce or consume: a producer or consumer span, or a Datadog stats point.
- A **node** is one side of a queue in one service: `(service, direction, system, destination, group)`.
  - `direction` is `out` for a publish and `in` for a consume.
  - `destination` is the topic, queue, exchange or stream.
  - `group` is the consumer group or subscription. Consumes only.
- A **pathway** is the chain of nodes a message went through, for example `checkout → kafka orders →
  payments (payments-svc) → kafka payments.completed → search-indexer`.
  - Its hash is FNV-1a 64 over `<parent pathway hash>>service|direction|system|destination|group`, as 16
    hex digits. The same topology always gets the same hash, on every server and in every test.
  - Environments are kept apart in the stats (the `env` column), not in the hash. So one pathway can be
    compared across `prod` and `staging`.
  - The last 16 nodes of a chain are stored for display.
- Each pathway node records two latencies:
  - **Edge latency**: the time since the upstream checkpoint. For a consume, this is the queue time
    (publish to consume). For a publish, it is the processing time (consume to the next publish).
  - **Pathway latency**: the time since the message's origin, the first publish. This is the end-to-end
    latency.
- Stats are kept per pathway, node, minute and env (`dsm_stats`, minute rows plus hour roll-ups):
  - messages, errors and unlinked messages;
  - edge and pathway latency sketches;
  - a payload size sketch and sum;
  - a sample trace for that bucket.

  Sketches are logarithmic histograms with 1% relative accuracy, γ = (1 + 0.01) / (1 − 0.01). They are
  stored as JSONB and merged in SQL on upsert, so any time range and any set of pathways can be merged
  into exact-to-1% percentiles.

## How pathways are derived from spans

1. **Record.** `writeSpans` calls the hook (`prepareDataStreams`, about 3 lines in `traces/store.ts`) for
   every span batch. A cheap pre-check skips batches without messaging spans. Each produce or consume
   span becomes a row in `dsm_checkpoints`, written in the same transaction as the spans but inside a
   savepoint, so a DSM failure never fails a span write. Spans are recorded even when the batch is not
   stored (`keep: false`). Each checkpoint carries the batch's sampling weight, so sampled traffic is
   scaled back up.
2. **Link.** The `dsm.process` loop (every 10 s, leader only) claims pending checkpoints and links each
   one to its upstream checkpoint:
   - A **consume** links to the publish that is its parent span, or to the publishes in its **span
     links**. Batch consumers link one message per link, up to 1000. Each linked message continues its
     own upstream pathway, so fan-in from several producers is split correctly. The edge latency is the
     queue time.
   - A **publish** links to the consume it happened under in the same service. The hook walks the
     publish's ancestors in the same batch, then the loop keeps walking through stored checkpoints. The
     edge latency is the processing time. A publish with no consume above it in its service is an
     **origin**: a new pathway starts there.
   - A receive span whose children are per-message process spans of the same queue is a **container**.
     It gets a pathway, but its children carry the message counts, so nothing is counted twice.
   - Upstream checkpoints that have not arrived yet are waited for, with backoff, for up to 10 minutes
     (`UNLINKED_AFTER_MS`). After that a consume is counted as **unlinked**: its pathway starts at the
     queue, and the UI shows the unlinked share so missing producer instrumentation is visible.
3. **Aggregate.** Linked checkpoints are added to `dsm_stats` and `dsm_pathways`. Span offsets go to
   `dsm_backlog` (see [Lag](#consumer-lag)), schema ids to `dsm_schemas`, and one recent message's
   metadata per topic to `dsm_message_samples`. Then the `data_streams.*` metrics are emitted.

Fan-out works naturally. Two consumer groups reading the same topic get two pathways under the same
parent, one per group.

### Supported systems and attributes

The extractor reads the OpenTelemetry messaging semantic conventions (current and older names) and the
tags Datadog tracers put on Kafka, RabbitMQ, SQS and SNS spans.

| What | Attributes, first match wins |
| --- | --- |
| System | `messaging.system`, normalized (`aws_sqs` → `sqs`, `kafkajs` → `kafka`, `amqp` → `rabbitmq`, `gcp_pubsub` → `pubsub`, …). Without it: `kafka.topic`, `amqp.*`, `aws.service` / `rpc.service` (`sqs`, `sns`, `kinesis`, `eventbridge`), `queuename`, `topicname`, a `component` naming pubsub, servicebus or nats, or a `peer.service` of the form `system:destination` |
| Direction | Span kind `producer` (out) or `consumer` (in). Otherwise `messaging.operation.type` / `messaging.operation` (publish, send, create, produce, SendMessage, PutRecord(s), PutEvents, basic.publish → out; receive, process, deliver, consume, ReceiveMessage, basic.deliver, basic.get, GetRecords → in). Otherwise `amqp.command` / `aws.operation` / `rpc.method`, then span names such as `kafka.produce`, `publish orders`, `process orders`. `settle`, `ack`, `nack` and `basic.consume` are not checkpoints |
| Destination | Kafka and others: `messaging.destination.name`, `messaging.destination`, `messaging.kafka.topic`, `kafka.topic`, `messaging.source.name`, `messaging.destination.template`, the Pub/Sub or Service Bus subscription, `topic`, `queue`. RabbitMQ: publishes use the exchange (`amqp.exchange`, `messaging.rabbitmq.exchange`, `messaging.destination.name`), or the routing key for the default exchange; consumes use the queue (`amqp.queue`, `messaging.rabbitmq.queue`, `messaging.source.name`), then the routing key. SQS: `aws.sqs.queue_name`, `queuename`, `messaging.destination.name`, else the last segment of the queue URL (`aws.sqs.queue_url`, `messaging.url`). SNS: `topicname`, `aws.sns.topic_name`, else the last segment of the topic ARN. Kinesis: `streamname`, `aws.kinesis.stream_name` |
| Consumer group | `messaging.consumer.group.name`, `messaging.kafka.consumer.group`, `messaging.kafka.consumer_group`, `kafka.group`, `kafka.group_id`, `kafka.consumer_group`, `messaging.eventhubs.consumer.group`, `messaging.destination.subscription.name`, the Pub/Sub or Service Bus subscription |
| Partition | `messaging.destination.partition.id`, `messaging.kafka.destination.partition`, `messaging.kafka.partition`, `kafka.partition`, `messaging.kafka.source.partition`, `partition` |
| Offset | `messaging.kafka.message.offset`, `messaging.kafka.offset`, `kafka.offset`, `kafka.message_offset`, `messaging.kafka.message_offset` |
| Batch size | Span links on a consume, one message per link up to 1000; otherwise `messaging.batch.message_count` |
| Payload size | `messaging.message.body.size`, `messaging.message_payload_size_bytes`, `messaging.message.payload_size_bytes`, `messaging.message.envelope.size`, `message.size`, `kafka.message.size` |
| Schema | `messaging.schema.id`, `schema.id`, `dsm.schema.id`, `messaging.message.schema.id`, `schema_id`, or a schema name (`messaging.schema.name`, `schema.name`, `dsm.schema.name`) |
| Message key / id | `messaging.kafka.message.key`, `kafka.message.key`, `messaging.message.id` (stored on message samples only) |
| Errors | Span status `error` |

Labelled systems: Kafka, RabbitMQ, Amazon SQS, SNS, Kinesis and EventBridge, Google Pub/Sub, Azure
Service Bus and Event Hubs, NATS, Redis Streams, Apache Pulsar, ActiveMQ, JMS, RocketMQ, IBM MQ and MQTT.
Any other `messaging.system` value works too, under its own name.

Instrumentations that produce these spans out of the box include:

| Language | Instrumentations |
| --- | --- |
| Java | OpenTelemetry Java agent (kafka-clients, Spring Kafka, RabbitMQ, JMS, AWS SDK SQS/SNS) or dd-java-agent |
| Python | `opentelemetry-instrumentation-kafka-python` / `confluent-kafka` / `pika` / `aio-pika` / `botocore`, or ddtrace |
| Node.js | `@opentelemetry/instrumentation-kafkajs` / `amqplib` / `aws-sdk`, or dd-trace |
| Go | otelsarama, franz-go kotel, confluent-kafka-go contrib, or dd-trace-go |
| .NET | Confluent.Kafka diagnostics, RabbitMQ.Client, AWSSDK instrumentation, or dd-trace-dotnet |
| Ruby | `opentelemetry-instrumentation-rdkafka` / `ruby_kafka` / `bunny` / `aws_sdk`, or ddtrace |

Consumers must continue the producer's trace: make the consume span a child of the context in the
message headers, or add a span link for batches. All the instrumentations above do this. When a
consumer starts a new trace without a link, its pathway starts at the queue and is shown as unlinked.

## Datadog compatibility

Datadog tracers with `DD_DATA_STREAMS_ENABLED=true` compute pathways in process. They send pipeline
stats to their agent as gzip msgpack on `POST /v0.1/pipeline_stats`. Opsvorn accepts these payloads
through `ingestPipelineStats(ctx, decodedPayload, {env})`:

- The Datadog agent receiver (the `tel-wire` area) decodes the msgpack body and calls
  `ingestPipelineStats`. It must advertise `/v0.1/pipeline_stats` in `/info` so tracers turn DSM on. Point
  `DD_TRACE_AGENT_URL` (or `DD_AGENT_HOST`) at Opsvorn.
- `POST /api/v1/data-streams/pipeline-stats` takes the same payload as JSON (see below).

How a payload maps onto Opsvorn:

- `Stats[].Stats[]` points become nodes. The `EdgeTags` give the direction (`direction:in|out`), the
  system (`type:`), the destination (`topic:`, `exchange:`, `queue:`, `stream:` or `subscription:`; URLs
  and ARNs are cut to their last segment) and the consumer group (`group:` / `consumer_group:`). The
  point's `Service` (or the payload's) gives the service.
- `PathwayLatency`, `EdgeLatency` and `PayloadSize` are DDSketch protobufs. They are decoded, including
  the per-language index mappings (Python and Node.js use ceiling indexing), and converted from seconds to
  milliseconds into Opsvorn sketches.
- Every checkpoint is reported twice by the tracer, in its own bucket (`current`) and in its pathway's
  start bucket (`origin`). Only the current copy is used.
- Datadog hashes chain over the parent hash just as Opsvorn's do. Each Datadog hash is mapped to an Opsvorn
  pathway once its parent is known (`dsm_dd_hashes`, kept 7 days).
  - Points whose parent has not been seen yet wait in `dsm_dd_pending` (`dsm.dd-pending` loop, every
    10 s).
  - After 10 minutes a waiting point starts a new pathway.
- `Backlogs` become offsets in `dsm_backlog`:
  - `type:kafka_produce` is the last written offset, stored as +1, the high watermark;
  - `kafka_high_watermark` is stored as is;
  - `kafka_commit` with `consumer_group` is stored as is.
- Buckets more than 24 h old or more than 10 min in the future are skipped.
- Stats are written with source `dd`. Reads prefer `dd` rows over span-derived rows per node, minute and
  env. So a service that is traced and also runs Datadog DSM is never counted twice. A Datadog pathway
  and a span-derived pathway with the same topology share the same Opsvorn hash.

## Intake API

Both routes take an ingest key (`Authorization: Bearer vgi_…`, `DD-API-KEY`, `X-Opsvorn-Key`, HTTP Basic
password or `?api-key=`), an API key, or a signed-in session.

`POST /api/v1/data-streams/backlog` (up to 4 MB) takes offsets, lag, depth or age from your own poller or
script:

```bash
curl -X POST "$OPSVORN/api/v1/data-streams/backlog" -H "Authorization: Bearer $OPSVORN_INGEST_KEY" \
  -H 'content-type: application/json' -d '{
  "points": [
    {"system": "kafka", "topic": "orders", "partition": 0, "kind": "produce", "value": 81234, "env": "prod"},
    {"system": "kafka", "topic": "orders", "partition": 0, "group": "payments-svc", "kind": "commit", "value": 81190, "env": "prod"},
    {"system": "sqs", "topic": "email-jobs", "kind": "depth", "value": 12},
    {"system": "sqs", "topic": "email-jobs", "kind": "age", "value": 41}
  ]}'
```

- `kind` is one of:
  - `produce`: the high watermark, the next offset to be written;
  - `commit`: the group's committed offset, the next to read;
  - `lag`: messages behind;
  - `depth`: messages waiting;
  - `age`: seconds the oldest message has waited.
- `partition` defaults to -1, meaning the whole topic.
- `timestamp` is epoch milliseconds within the last 2 days and defaults to now.
- The response is `{accepted, written}`.

`POST /api/v1/data-streams/pipeline-stats` (up to 8 MB) takes a Datadog pipeline stats payload as JSON:

- `Hash` and `ParentHash` are decimal strings or numbers.
- Sketches are base64 DDSketch protobufs.

The response gives the points mapped, pending and skipped.

## Consumer lag

`dsm_backlog` keeps per-minute timelines per `(system, topic, group, partition, kind, env)`, merged from
every source. Offsets keep the highest value of the minute and never go back. Lag, depth and age keep
the latest value of the minute.

| Source | What it gives |
| --- | --- |
| Datadog backlogs | Produce and commit offsets per partition, every 10 s |
| Spans (`dsm.process`) | A traced publish with an offset records `offset + 1` as the partition's produce offset. A traced consume of a consumer group records `offset + 1` as the group's commit offset |
| Kafka clusters (`dsm.kafka`) | High watermarks and committed offsets per partition, polled by Opsvorn (see below) |
| `POST /data-streams/backlog` | Anything, from your own poller |
| Lag and depth metrics (`dsm.lag-metrics`, every minute) | `kafka.consumer_group.lag` (and `_sum`), `kafka_consumergroup_lag` (and `_sum`, kafka_exporter), `kafka.consumer_lag`, `kafka.estimated_consumer_lag` (seconds), `rabbitmq.queue.messages`, `rabbitmq.message.current` (summed), `rabbitmq_queue_messages`, `aws.sqs.approximate_number_of_messages_visible` (depth), `aws.sqs.approximate_age_of_oldest_message` (age) |

Lag for a consumer group, or for a queue, at time `t` uses the best data available:

1. **Offsets.** Per partition, `lag = produce − commit`, using the produce timeline from any env when the
   group's env has none, since offsets don't depend on env.
   - **Lag in seconds** is how long the oldest unconsumed message has waited. The committed offset is the
     next message to read, so the answer is the time the produce timeline reached `commit + 1`,
     interpolated linearly between observations, subtracted from the time of the snapshot. When the
     consumer is further behind than the timeline goes back, it is extrapolated from the oldest
     observation at the produce rate.
   - **Snapshot time.** A commit seen with the newest produce offset (within 30 s) is a current snapshot,
     as a poll or a traced consume is, and lag in seconds is measured at the snapshot, for up to two
     reporting intervals (at least 2 minutes) after it. So a group half a second behind reads half a
     second between polls, not the time since the last poll. A commit older than the newest produce
     offset means the group stopped reporting while messages kept arriving, as a dead consumer does:
     its lag in seconds keeps growing until `t`, and it counts as committing nothing since.
   - The group's value is the worst partition.
2. **Lag metrics**, when there are no offsets for the group:
   - messages are per partition, or the `_sum` total;
   - seconds come from an age metric (`kafka.estimated_consumer_lag`) when there is one; otherwise from
     the produce timeline, when offsets are known for the topic; otherwise lag ÷ produce rate (Little's
     law).
3. **Queue depth and age** (SQS, RabbitMQ, any queue without groups):
   - messages are the depth;
   - seconds are the age of the oldest message, or depth ÷ arrival rate.

Depth, age and lag-metric observations older than 15 minutes are ignored.

**Rates, drain time and trend.**
- Produce and consume rates come from the offset timelines over the last 10 minutes, or from
  `dsm_stats` throughput when there are no offsets.
- Drain time is `lag ÷ (consume rate − produce rate)`.
- The trend is `caught_up` without lag. Otherwise it is `draining` or `growing` when the rates differ by
  more than their noise: enough to move the lag by a tenth of itself, and by ten seconds of traffic, over
  the 10-minute window (with a small lag, a consumer about 2% slower than its producers is `growing`).
  Offsets polled a moment apart, consumers a few messages behind and batch consumers committing in steps
  stay `steady`.

**Throughput from offsets.** Topics nobody traces have no `dsm_stats`, so the Queues list and the queue
page count their messages from the offsets: a topic with no traced producer uses the increase of its
produce offsets, and a group with no traced service the increase of its committed offsets (per
partition, from the env that saw the most). These rates are marked *from broker offsets* in the UI and
with `fromOffsets` in the API. Traced producers and groups keep their span counts. Offsets are kept for
2 days, so on longer ranges only the last 2 days are counted.

In the queue throughput chart, a bucket's offset rate is the counter increase between the polls that
bound it over the time between them, so every poll interval counts in one bucket and buckets between
sparse polls read the rate across them. The newest bucket is still filling: it is measured over the step
before now, for traced counts too, ending at the latest poll while the next one is due (and starting at
the poll nearest a step before it) and leaving out the current minute until it is over (its row holds
that minute's polls so far). So it spans whole polled minutes, even when polls drift or a restarted
poller changes their phase, and the right edge neither dips nor spikes when a batch consumer commits.

**Lag charts** on the queue page show each bucket's peak, sampled at the end of every minute in it (at
most 30 samples a bucket): a batch consumer's lag reads the height it reaches before each commit in every
bucket, the newest one too, instead of wherever a sample falls in its cycle. The stats and the consumer
group table above the charts show the lag now.

### Direct Kafka lag polling

Admins can add Kafka clusters under **Data streams → Setup → Kafka clusters**, or with
`POST /api/v1/data-streams/kafka-clusters`. A cluster has:

- bootstrap brokers (`host:port`, comma separated; the port defaults to 9092);
- the consumer groups to read committed offsets for;
- optional topics (empty means every topic the groups have committed offsets on);
- an env for the backlog points;
- an interval (10 s to 1 h, 30 s by default).

The leader-only `dsm.kafka` loop polls every enabled cluster that is due, four at a time. The client
(`kafka.ts`) speaks the Kafka protocol over plain TCP, with no Kafka library:

1. `ApiVersions` on each connection picks the highest version both sides speak, for Kafka 0.10.1
   through 4.x. Kafka-compatible brokers that implement these APIs, such as Redpanda, should work too.
2. `Metadata` finds the partition leaders, and `ListOffsets` asks each leader for the high watermarks of
   its own partitions.
3. `FindCoordinator` and `OffsetFetch` read each group's committed offsets from its coordinator. A
   coordinator that is loading or moved is asked again up to three times.

High watermarks are written as `produce` offsets and committed offsets as `commit` offsets (source
`poller`). Lag in offsets and in seconds, drain time and `lag_seconds` monitors then work without
tracing the consumers. A failure for one group, topic or broker doesn't stop the rest. Problems are
shown on the cluster (`lastError`), for example `group search-indexer: GROUP_AUTHORIZATION_FAILED`, or
`group billing: no committed offsets` for a group that has not committed. **Poll now** runs a poll at
once, also for a disabled cluster, so a configuration can be tried before it is enabled.

Limits:
- **PLAINTEXT listeners only.** There is no TLS or SASL yet. For a secured cluster, run a poller next to
  the brokers (below), or use lag metrics from an exporter.
- **Topic auto-creation on old brokers.** Opsvorn asks brokers not to create topics it looks up (Metadata
  v4+). Brokers older than Kafka 0.11 don't support that flag and may create a listed topic that doesn't
  exist when `auto.create.topics.enable` is on, so list only existing topics for them.
- Opsvorn opens TCP connections to the configured brokers from the leader, which is why only admins can
  configure clusters.

The client has no database dependency. A private-location runner or a script next to the brokers can
run it and post the result to the backlog intake:

```ts
import { fetchKafkaLag, kafkaIntakeBody } from './telemetry/datastreams/kafka';

const snapshot = await fetchKafkaLag({ brokers: [{ host: 'kafka-1', port: 9092 }], groups: ['billing'] });
await fetch(`${opsvorn}/api/v1/data-streams/backlog`, {
  method: 'POST',
  headers: { authorization: `Bearer ${ingestKey}`, 'content-type': 'application/json' },
  body: JSON.stringify(kafkaIntakeBody(snapshot, 'prod')),
});
```

## Monitors

Data streams monitors live in `dsm_monitors`. Create them with `POST /api/v1/data-streams/monitors`, or
from any pathway, queue or consumer group in the UI. `POST /data-streams/monitors/preview` evaluates a
definition without saving it. The `dsm.monitors` loop evaluates every enabled monitor each minute.

| Rule | Value | Target | How it is evaluated |
| --- | --- | --- | --- |
| `e2e_latency` | ms | A pathway, or everything consumed from a queue (system, topic, optional group) | The chosen percentile (p50 to p99) of the merged pathway-latency sketches over the window |
| `lag_seconds` | s | A queue and optional group | The worst lag in seconds over its groups and partitions (last 30 min of backlog data) |
| `throughput_drop` | % | A pathway or a queue | Messages in the window against the same window a week earlier (hour rows), ignoring the two minutes still linking |
| `consumer_stopped` | messages | A queue and optional group | Alerts when nothing was consumed in the window (no traced consumes and no commit movement) while the backlog grew to at least the threshold |

A monitor's state is `ok`, `warn`, `alert` or `no_data`. Transitions act on the last state acted on:

- **`alert`** pages the monitor's on-call service with `createAlert`:
  - source `data-streams`;
  - the monitor's severity;
  - dedup key `dsm:<pathway:hash | queue:system/topic[/group]>[@env]:<rule>`, for example
    `dsm:queue:kafka/payments.completed/search-indexer@prod:lag_seconds`.

  It also notifies the monitor's channels as triggered.
- **`warn`** notifies the channels as degraded. Coming down from `alert`, it resolves the page.
- **`ok`** resolves the page and notifies the channels as resolved.
- **`no_data`** keeps an open page open, because a stopped pipeline is not a recovery. An
  `alert → no_data → ok` sequence still resolves.
- Deleting, disabling or retargeting a monitor resolves its page.

Viewers can list and preview monitors. Responders can create, edit and delete them.

Thresholds are drawn as dashed lines: `e2e_latency` monitors on their pathway's end-to-end latency chart,
and `lag_seconds` monitors on their queue's lag-in-time chart. Each monitor's label, naming both values,
sits on its lower line, which is shown whenever either line is in range.

## Metrics

Streams data is also written as metrics, so dashboards, SLOs and metric monitors work on it. Every
series is tagged `type` (the system), `topic`, `group`, `env` and, for stats, `service`, `direction`
and `pathway`.

| Metric | Kind | Notes |
| --- | --- | --- |
| `data_streams.throughput` | count | Messages per node and minute, written as deltas when stats are written (late links included) |
| `data_streams.errors` | count | Failed produces and consumes |
| `data_streams.latency` | distribution, ms | `pathway_type:edge` and `pathway_type:full` (end to end) |
| `data_streams.payload_size` | distribution, bytes | |
| `data_streams.lag_offsets` | gauge | Messages behind or waiting, every minute (`dsm.metrics`) |
| `data_streams.lag_seconds` | gauge | Seconds the oldest unconsumed message has waited |

Span-derived deltas are skipped for nodes that a Datadog tracer reported in the last 15 minutes, so the
two sources are never added together.

## API

All routes are under `/api/v1`. Reads take `from` and `to` (epoch ms; by default the last hour), and
`env`, `system`, `service` and `search` where they apply. Minute rows serve ranges up to 6 h; longer
ranges use hour rows (`resFor`).

| Route | What |
| --- | --- |
| `GET /data-streams/filters` | Envs, systems and services with data |
| `GET /data-streams/map` | Services and queues with throughput, latency, lag and health per edge |
| `GET /data-streams/pathways`, `GET /data-streams/pathways/:hash` | Pathway list; detail with per-hop latency, the slowest hop and bottleneck insight, series, downstream pathways and sample traces |
| `GET /data-streams/queues`, `GET /data-streams/queues/:system/*` | Queues with producers, consumer groups and lag; detail with per-partition lag, lag series, schemas and message samples |
| `GET /data-streams/services/:service` | One service's inbound and outbound streams (for links from APM service pages) |
| `GET /data-streams/setup` | What is reporting: checkpoints by state, pathways by source, Datadog stats, backlog sources, lag metrics seen, monitors |
| `GET /data-streams/monitors`, `POST /data-streams/monitors/preview` | Monitors with state (viewer) |
| `POST /data-streams/monitors`, `PATCH`/`DELETE /data-streams/monitors/:id` | Manage monitors (responder) |
| `GET /data-streams/kafka-clusters` | Kafka clusters polled for offsets, with the last poll time and error (viewer) |
| `POST /data-streams/kafka-clusters`, `PATCH`/`DELETE /data-streams/kafka-clusters/:id` | Manage Kafka clusters (admin). Changing brokers, groups, topics or `enabled` clears the poll status, so the next loop run polls |
| `POST /data-streams/kafka-clusters/:id/poll` | Poll now (admin): topics, partitions, groups, points written, lag per group and topic, errors |
| `POST /data-streams/backlog`, `POST /data-streams/pipeline-stats` | Intake (see above) |

The UI lives under `/data-streams`, with the map, `pathways`, `queues`, `monitors` and `setup`.
`/data-streams?service=<name>` focuses the map on one service.

## Background loops and retention

Every loop runs on the leader only.

| Loop | Every | Work |
| --- | --- | --- |
| `dsm.process` | 10 s | Links checkpoints in batches of 5000 until caught up or for 8 s at most |
| `dsm.dd-pending` | 10 s | Maps Datadog points whose parent has arrived; roots those that waited 10 min |
| `dsm.kafka` | 10 s | Polls the Kafka clusters whose interval has passed |
| `dsm.lag-metrics` | 1 min | Copies lag and depth metrics into `dsm_backlog` |
| `dsm.metrics` | 1 min | Writes the `data_streams.lag_*` gauges |
| `dsm.monitors` | 1 min | Evaluates monitors, pages and resolves |
| `dsm.retention` | 10 min | Prunes the tables below |

| Data | Kept |
| --- | --- |
| `dsm_checkpoints` | 6 h (long enough for late spans to link) |
| `dsm_stats` minute rows / hour rows | 3 days / 30 days |
| `dsm_backlog` | 2 days |
| `dsm_dd_pending` / `dsm_dd_hashes` | 1 h / 7 days |
| `dsm_message_samples` | 3 days, at most 50 per topic |
| `dsm_pathways`, `dsm_schemas` | 30 days after last seen |

## Limits

- **Sampling.** Span-derived counts are scaled by the batch weight that `writeSpans` receives. They are
  as accurate as the sampling is uniform. Datadog stats, which count every message, win wherever both
  exist.
- **Lag in seconds from sampled spans.** With span offsets only, the produce timeline has a point for
  each *traced* publish of a partition. While the group is behind, lag in seconds can be overestimated
  by up to the gap between traced publishes on that partition. With 1 traced message per partition per
  minute, that is up to a minute. A lag sample that falls between a traced publish and its consume reads
  that message's weight as lag, aged by that same gap, so a chart or `lag_seconds` monitor can briefly
  see a group that keeps up as behind. Partitions without traced publishes have no span offsets at all.
  Datadog backlogs (every 10 s), lag metrics or the backlog API give exact timelines.
- **Unlinked consumes.** A consumer that does not continue the producer's trace, by parent or span link,
  starts its pathway at the queue. Its queue time and end-to-end latency are then unknown, and the UI
  counts it as unlinked.
- **Late spans.** A consume whose publish has not arrived waits up to 10 minutes for it. A consume that
  arrives late links to its stored publish for as long as checkpoints are kept (6 h). Its stats are
  added to the minute it was consumed in, and its metric deltas are emitted when it links.
- **Chains.** Pathways keep their full hash chain, but only the last 16 nodes are stored for display.

## Demo and development

- `pnpm demo` seeds the Acme pipeline through `scripts/demo-dsm.ts`. It writes about 6 hours of
  realistic, sampled messaging traces in the existing demo shop's topology:
  - `checkout` publishes Kafka `orders`;
  - `payments` (group `payments-svc`) consumes `orders` and publishes `payments.completed`;
  - `notifications` and `search-indexer` consume `payments.completed`;
  - `notifications` uses SQS `email-jobs`, consumed by `email-sender`;
  - `inventory` publishes RabbitMQ `inventory.updates`, consumed by `catalog`.

  The seed also writes:
  - a Datadog-DSM-instrumented `ledger → reporting` pathway;
  - SQS depth and age, RabbitMQ depth and `kafka.consumer_group.lag` metrics;
  - four monitors.

  It replays a `search-indexer` lag spike about 2 hours ago, whose page was acknowledged, annotated and
  resolved, and leaves a live receipt-email latency warning. A live loop keeps traffic flowing while the
  demo runs.
- `cd apps/server && PORT=4036 pnpm exec tsx scripts/dev-dsm.ts` runs an in-memory Opsvorn with only this
  seed. `DSM_HOURS` sets the history length (default 6) and `DSM_LIVE=0` turns off the live loop. It
  creates a pager webhook to a local sink. Log in as `dev@example.com` / `opsvorn-dev-pass`.
  - It also starts two fake Kafka brokers on 127.0.0.1 (`test/dsm-fake-kafka.ts`, the fake the tests
    use) and adds them as the `clickstream-prod` cluster, polled every 10 seconds.
  - Topic `clickstream` is read by `sessionizer`, which keeps up, and by `warehouse-loader`, an untraced
    batch job that commits every five minutes. Its saw-tooth lag comes only from the polled offsets.

## Pathway context propagation (spec for Opsvorn SDKs)

Opsvorn derives pathways from trace context, so SDKs need no DSM-specific code today. To make pathways
complete and exact, Opsvorn SDK messaging integrations must do the following.

1. **Producer spans.**
   - Create a span of kind `producer` for every publish, named `publish <destination>`.
   - Set `messaging.system`, `messaging.destination.name`, `messaging.operation.type=publish` and, when
     known, `messaging.destination.partition.id`, `messaging.kafka.message.offset` (from the send
     acknowledgement), `messaging.message.body.size`, `messaging.schema.id` (for example the Confluent
     schema registry id) and `messaging.kafka.message.key`.
   - Inject W3C `traceparent` and `tracestate` into the message headers or attributes. For Kafka these
     are record headers; for RabbitMQ, AMQP headers; for SQS and SNS, message attributes.
2. **Consumer spans.**
   - Create a span of kind `consumer` with `messaging.operation.type=process` (or `receive`) and the
     consumer group in `messaging.consumer.group.name`.
   - For a single message, make it a **child** of the extracted context.
   - For a batch, create one `receive` span with one **span link** per message context (at most 1000),
     plus optional per-message `process` children. Opsvorn counts the receive as a container and the
     children as messages.
   - Set the partition and offset of the record, so Opsvorn can compute commit offsets and lag without a
     poller.
3. **Sampling.** Always propagate context, including for unsampled traces, so a sampled consumer can
   still link to its producer. Sample messaging spans by trace, with the same decision at both ends.
   Report the sample rate so intake can pass it to `writeSpans` as the batch weight.
4. **Optional header for unsampled producers (proposed).** The SDK sets
   `opsvorn-pathway: 1;<pathway hash>;<origin ms>;<edge start ms>` on publish, computing the hash with the
   algorithm in `model.ts` (FNV-1a 64 over the parent hash and the node key). It copies the header into
   the consumer span as the attributes `opsvorn.pathway.parent`, `opsvorn.pathway.origin_ms` and
   `opsvorn.pathway.edge_start_ms`. This works like Datadog's `dd-pathway-ctx-base64` and lets a consume
   link when its producer span was not sampled. The server does not read these attributes yet (see
   Limits); once it does, `process.ts` will use them for consumes it cannot link through spans before
   counting them as unlinked.
