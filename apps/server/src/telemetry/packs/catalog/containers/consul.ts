import { board, count, ctr, ddGuide, definePack, dist, fileLogsGuides, gauge, gg, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, rate, row, top, ts } from '../../build';

const D = '{consul_datacenter:$consul_datacenter}';

export default definePack({
  id: 'consul',
  name: 'Consul',
  version: '1.0.0',
  category: 'containers',
  description: 'Raft leadership and peers, autopilot health, critical services and nodes from the catalog, RPC and KV latency, gossip flaps and server logs.',
  overview: `Consul is the source of truth for service discovery and often for configuration, so losing quorum or a leader takes many services down with it. This pack watches the server cluster (Raft peers, leader elections, autopilot health, commit time), the catalog (critical services and nodes) and the gossip layer (member flaps), and parses Consul's log so elections, failed health checks and ACL denials are searchable.`,
  logo: { monogram: 'Co', color: '#E03875' },
  keywords: ['consul', 'hashicorp', 'service discovery', 'service mesh', 'raft', 'kv'],
  links: [{ label: 'Consul telemetry', url: 'https://developer.hashicorp.com/consul/docs/agent/telemetry' }],
  tagMap: { prometheus: { host: 'instance' } },
  metrics: [
    gauge('consul.peers', 'server', 'Raft peers in the server cluster.', {}, true),
    gauge('consul.autopilot.healthy', null, '1 when every server is healthy according to autopilot.', { prometheus: 'consul_autopilot_healthy' }, true),
    gauge('consul.catalog.services_critical', 'service', 'Services with at least one critical health check.', {}),
    gauge('consul.catalog.nodes_critical', 'node', 'Nodes with a critical health check.', {}),
    gauge('consul.catalog.total_nodes', 'node', 'Registered nodes.', {}),
    count('consul.raft.state.leader', 'election', 'Leader elections won.', { prometheus: ctr('consul_raft_state_leader') }),
    dist('consul.raft.commitTime', 'millisecond', 'Time to commit a Raft log entry on the leader.', { prometheus: 'consul_raft_commitTime' }),
    dist('consul.kvs.apply', 'millisecond', 'Time to apply a KV update.', { prometheus: 'consul_kvs_apply' }),
    rate('consul.rpc.request', 'request/second', 'RPC requests served by servers.', { prometheus: ctr('consul_rpc_request') }),
    count('consul.serf.member.flap', 'event', 'Gossip members marked failed and then alive again.', { prometheus: ctr('consul_serf_member_flap') }),
    gauge('consul.runtime.num_goroutines', 'goroutine', 'Goroutines in the Consul agent.', { prometheus: gg('consul_runtime_num_goroutines') }),
  ],
  sources: [
    ddGuide({
      check: 'consul',
      intro: 'Enable the consul check on each agent and point it at the local HTTP API.',
      config: `init_config:

instances:
  - url: http://localhost:8500
    catalog_checks: true
    network_latency_checks: true`,
      logs: `- type: file
  path: /var/log/consul/consul.log
  source: consul
  service: consul`,
    }),
    promGuide({
      exporter: "Consul's agent metrics endpoint",
      port: 8500,
      job: 'consul',
      path: '/v1/agent/metrics?format=prometheus',
      intro: 'Set telemetry { prometheus_retention_time = "60s", disable_hostname = true } in the agent config. With ACLs enabled, scrape with a token that has agent:read.',
    }),
    ...fileLogsGuides({ source: 'consul', paths: ['/var/log/consul/*.log'], service: 'consul' }),
  ],
  logs: [
    {
      source: 'consul',
      title: 'Agent log',
      processors: [
        { type: 'grok', name: 'Parse', rules: ['%{TIMESTAMP_ISO8601:date}\\s+\\[%{LOGLEVEL:level}\\]\\s+%{NOTSPACE:consul.module}:\\s+%{GREEDYDATA:msg}', '%{TIMESTAMP_ISO8601:date}\\s+\\[%{LOGLEVEL:level}\\]\\s+%{GREEDYDATA:msg}'] },
        { type: 'kv', name: 'Fields', source: 'msg', target: 'consul', override: false },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        '2024-05-01T12:00:01.123Z [INFO]  agent.server.raft: entering leader state: leader="Node at 10.0.1.12:8300 [Leader]"',
        '2024-05-01T12:00:02.456Z [WARN]  agent: Check is now critical: check=service:payments-1',
        '2024-05-01T12:00:03.789Z [ERROR] agent.server.rpc: RPC failed to server: method=Catalog.Register server=10.0.1.13:8300 error="rpc error making call: Permission denied"',
      ],
      expect: {
        '0': { status: 'info', '@consul.module': 'agent.server.raft' },
        '1': { status: 'warn', '@consul.check': 'service:payments-1' },
        '2': { status: 'error', '@consul.method': 'Catalog.Register' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Consul overview',
      description: 'Server health, catalog health and gossip per datacenter.',
      vars: ['consul_datacenter'],
      varMetric: 'consul.peers',
      rows: [
        row(
          3,
          qv('Raft peers', `max:consul.peers${D}`, { unit: 'server', warn: 3, crit: 2, below: true }),
          qv('Autopilot healthy', `min:consul.autopilot.healthy${D}`, { crit: 1, below: true, precision: 0 }),
          qv('Critical services', `max:consul.catalog.services_critical${D}`, { unit: 'service', warn: 1, crit: 5 }),
          qv('Critical nodes', `max:consul.catalog.nodes_critical${D}`, { unit: 'node', warn: 1, crit: 3 }),
        ),
        row(
          5,
          ts('Raft commit time (p95)', `p95:consul.raft.commitTime${D}`, { unit: 'millisecond' }),
          ts('KV apply time (p95)', `p95:consul.kvs.apply${D}`, { unit: 'millisecond' }),
        ),
        row(
          5,
          ts('RPC requests', `sum:consul.rpc.request${D} by {host}`, { unit: 'request/second' }),
          ts('Leader elections and member flaps', [`sum:consul.raft.state.leader${D}.as_count()`, `sum:consul.serf.member.flap${D}.as_count()`], { display: 'bars' }),
        ),
        row(
          5,
          top('Most goroutines', `max:consul.runtime.num_goroutines${D} by {host}`, { unit: 'goroutine' }),
          top('Noisiest modules', lq('source:consul status:(warn OR error)', { groupBy: ['@consul.module'] }), { reducer: 'sum' }),
          monitorSummary('consul', { w: 4 }),
        ),
        row(6, logStream('source:consul', { title: 'Agent log', columns: ['host', 'status', 'consul.module'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('autopilot', 'Consul servers are unhealthy', 'min:consul.autopilot.healthy{*} by {consul_datacenter}', {
      critical: 1,
      comparator: '<',
      multiAlert: true,
      severity: 'critical',
      description: 'Autopilot reports at least one unhealthy server; the cluster may be one failure away from losing quorum.',
      message: msg('Consul autopilot is unhealthy in {{group.consul_datacenter}}.', 'Check consul operator autopilot state and the server logs.'),
    }),
    metricMonitor('critical-services', 'Consul services are critical', 'max:consul.catalog.services_critical{*} by {consul_datacenter}', {
      critical: 5,
      warning: 1,
      multiAlert: true,
      description: 'Services registered in the catalog with a failing health check.',
      message: msg('{{value}} services are critical in {{group.consul_datacenter}}.'),
    }),
    metricMonitor('elections', 'Consul leader is flapping', 'sum:consul.raft.state.leader{*}.as_count()', {
      critical: 2,
      aggregation: 'sum',
      window: 900,
      recommended: false,
      description: 'More than two leader elections in 15 minutes usually means network or disk trouble on the servers.',
      message: msg('{{value}} Consul leader elections in 15 minutes.'),
    }),
    logMonitor('acl-denied', 'Consul is denying requests', 'source:consul "Permission denied"', {
      critical: 20,
      recommended: false,
      description: 'Requests rejected by ACLs, often an expired or mis-scoped token.',
      message: msg('{{value}} ACL denials in 5 minutes.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['consul.'], prometheus: ['consul_'] },
    logSources: ['consul'],
  },
});
