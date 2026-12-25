import { board, count, definePack, fileLogsGuides, gauge, logStream, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';

const I = '{server_id:$server_id}';

export default definePack({
  id: 'nats',
  name: 'NATS & JetStream',
  version: '1.0.0',
  category: 'messaging',
  canonical: 'prometheus',
  description: 'Connections, subscriptions, message and byte throughput, slow consumers and JetStream consumer backlogs for NATS servers.',
  overview: `Monitor NATS core and JetStream with the official prometheus-nats-exporter: client connections, subscriptions, messages and bytes in and out, slow consumers, server memory and CPU, plus JetStream pending and ack-pending messages per stream consumer.

Server logs are parsed for level so errors and slow-consumer warnings are searchable.`,
  logo: { monogram: 'N', color: '#27AAE1' },
  keywords: ['nats', 'jetstream', 'synadia', 'pubsub', 'messaging', 'cncf'],
  links: [{ label: 'prometheus-nats-exporter', url: 'https://github.com/nats-io/prometheus-nats-exporter' }],
  tagMap: { datadog: { server_id: 'host' } },
  metrics: [
    gauge('gnatsd_varz_connections', 'connection', 'Client connections.', { datadog: 'gnatsd.connections' }, true),
    gauge('gnatsd_varz_subscriptions', 'subscription', 'Active subscriptions.', { datadog: 'gnatsd.subscriptions' }),
    count('gnatsd_varz_in_msgs', 'message', 'Messages received.', { datadog: 'gnatsd.in_msgs' }),
    count('gnatsd_varz_out_msgs', 'message', 'Messages delivered.', { datadog: 'gnatsd.out_msgs' }),
    count('gnatsd_varz_in_bytes', 'byte', 'Bytes received.', { datadog: 'gnatsd.in_bytes' }),
    count('gnatsd_varz_out_bytes', 'byte', 'Bytes delivered.', { datadog: 'gnatsd.out_bytes' }),
    gauge('gnatsd_varz_slow_consumers', 'consumer', 'Slow consumers disconnected since start.', { datadog: 'gnatsd.slow_consumers' }),
    gauge('gnatsd_varz_mem', 'byte', 'Server memory.', { datadog: 'gnatsd.mem' }),
    gauge('gnatsd_varz_cpu', 'percent', 'Server CPU.', { datadog: 'gnatsd.cpu' }),
    gauge('jetstream_consumer_num_pending', 'message', 'Messages a JetStream consumer has not received yet.', {}),
    gauge('jetstream_consumer_num_ack_pending', 'message', 'Messages delivered but not acknowledged.', {}),
  ],
  sources: [
    promGuide({
      exporter: 'prometheus-nats-exporter',
      port: 7777,
      job: 'nats',
      run: 'docker run -d --name nats-exporter -p 7777:7777 natsio/prometheus-nats-exporter -varz -connz -jsz=all http://nats:8222',
    }),
    ...fileLogsGuides({ source: 'nats', paths: ['/var/log/nats/nats-server.log'], service: 'nats' }),
  ],
  logs: [
    {
      source: 'nats',
      title: 'Server log',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['\\[%{INT:pid:int}\\] %{DATA:date} %{TIME} \\[%{WORD:level_code}\\] %{GREEDYDATA:msg}'] },
        { type: 'lookup', name: 'Level', source: 'level_code', target: 'severity', table: { TRC: 'debug', DBG: 'debug', INF: 'info', WRN: 'warning', ERR: 'error', FTL: 'critical' }, defaultValue: 'info' },
        { type: 'status_remapper', name: 'Status', sources: ['severity'] },
      ],
      samples: [
        '[1] 2024/05/01 12:00:01.123456 [INF] Server is ready',
        '[1] 2024/05/01 12:00:02.456789 [WRN] 10.0.0.8:53412 - cid:42 - "v1.31.0:go" - Slow Consumer Detected: WriteDeadline of 10s exceeded with 512 chunks of 4194304 total bytes.',
        '[1] 2024/05/01 12:00:03.789012 [ERR] 10.0.0.9:4222 - rid:7 - Error trying to connect to route: dial tcp 10.0.0.9:6222: connect: connection refused',
      ],
      expect: {
        '0': { status: 'info', '@pid': 1 },
        '1': { status: 'warn' },
        '2': { status: 'error' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'NATS overview',
      description: 'Connections, throughput, slow consumers and JetStream backlogs for every server.',
      vars: ['server_id'],
      varMetric: 'gnatsd_varz_connections',
      rows: [
        row(
          3,
          qv('Connections', `sum:gnatsd_varz_connections${I}`, { unit: 'connection' }),
          qv('Messages in', `sum:gnatsd_varz_in_msgs${I}.as_rate()`, { unit: 'message/second' }),
          qv('Slow consumers', `max:gnatsd_varz_slow_consumers${I}`, { unit: 'consumer', reducer: 'max', warn: 1, crit: 10 }),
          qv('JetStream pending', `sum:jetstream_consumer_num_pending${I}`, { unit: 'message', warn: 10000, crit: 100000 }),
        ),
        row(
          5,
          ts('Messages', [`sum:gnatsd_varz_in_msgs${I}.as_rate()`, `sum:gnatsd_varz_out_msgs${I}.as_rate()`], { unit: 'message/second' }),
          ts('Bytes', [`sum:gnatsd_varz_in_bytes${I}.as_rate()`, `sum:gnatsd_varz_out_bytes${I}.as_rate()`], { unit: 'byte/second' }),
        ),
        row(
          5,
          ts('Connections and subscriptions', [`sum:gnatsd_varz_connections${I} by {server_id}`, `sum:gnatsd_varz_subscriptions${I} by {server_id}`]),
          ts('Server memory', `max:gnatsd_varz_mem${I} by {server_id}`, { unit: 'byte' }),
        ),
        row(
          5,
          top('JetStream pending by consumer', `max:jetstream_consumer_num_pending${I} by {stream_name,consumer_name}`, { unit: 'message' }),
          top('Ack pending by consumer', `max:jetstream_consumer_num_ack_pending${I} by {stream_name,consumer_name}`, { unit: 'message' }),
          monitorSummary('nats', { w: 4 }),
        ),
        row(6, logStream('source:nats', { title: 'Server log', columns: ['host', 'status'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('jetstream-backlog', 'JetStream consumer is falling behind', 'max:jetstream_consumer_num_pending{*} by {stream_name,consumer_name}', {
      critical: 100000,
      warning: 10000,
      window: 600,
      aggregation: 'min',
      multiAlert: true,
      severity: 'high',
      description: 'Pending messages have stayed high for 10 minutes.',
      message: msg('{{group.consumer_name}} on {{group.stream_name}} has {{value}} pending messages.', 'Scale the consuming service or check for redelivery loops (ack pending).'),
    }),
    metricMonitor('slow-consumers', 'Slow consumers are being disconnected', 'max:gnatsd_varz_slow_consumers{*} by {server_id}', {
      critical: 10,
      warning: 1,
      aggregation: 'max',
      multiAlert: true,
      recommended: false,
      description: 'The server has cut off clients that could not keep up.',
      message: msg('{{group.server_id}} has disconnected {{value}} slow consumers.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['gnatsd_', 'jetstream_'], datadog: ['gnatsd.'] },
    logSources: ['nats', 'nats-server'],
    messagingSystems: ['nats'],
  },
});
