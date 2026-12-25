import { board, count, ddGuide, definePack, dist, fileLogsGuides, formulaMonitor, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, promGuide, qv, row, top, ts } from '../../build';

const I = '{instance:$instance}';

export default definePack({
  id: 'etcd',
  name: 'etcd',
  version: '1.0.0',
  category: 'containers',
  canonical: 'prometheus',
  description: 'Leader presence and changes, failed and pending proposals, WAL fsync and backend commit latency, database size against quota, and slow-request logs.',
  overview: `etcd holds Kubernetes' entire state; when its disk is slow or a member loses the leader, the API server stalls. This pack tracks leadership (has leader, leader changes), consensus (failed and pending proposals), disk latency (WAL fsync and backend commit p99, which etcd wants under 10 ms and 25 ms) and the database size against its quota, and parses etcd's JSON log with a category for "apply request took too long" warnings.`,
  logo: { monogram: 'et', color: '#419EDA' },
  keywords: ['etcd', 'raft', 'kubernetes control plane', 'key-value store', 'cncf'],
  links: [{ label: 'etcd metrics', url: 'https://etcd.io/docs/latest/metrics/' }],
  tagMap: { datadog: { instance: 'host' } },
  metrics: [
    gauge('etcd_server_has_leader', null, '1 when this member sees a leader.', { datadog: 'etcd.server.has_leader' }, true),
    count('etcd_server_leader_changes_seen_total', 'change', 'Leader changes seen by this member.', { datadog: 'etcd.server.leader_changes_seen.count' }),
    count('etcd_server_proposals_failed_total', 'proposal', 'Failed Raft proposals.', { datadog: 'etcd.server.proposals_failed.count' }),
    gauge('etcd_server_proposals_pending', 'proposal', 'Pending Raft proposals.', { datadog: 'etcd.server.proposals_pending' }),
    dist('etcd_disk_wal_fsync_duration_seconds', 'second', 'WAL fsync latency.', { datadog: 'etcd.disk.wal_fsync_duration.seconds' }),
    dist('etcd_disk_backend_commit_duration_seconds', 'second', 'Backend commit latency.', { datadog: 'etcd.disk.backend_commit_duration.seconds' }),
    gauge('etcd_mvcc_db_total_size_in_bytes', 'byte', 'Physical size of the backend database.', { datadog: 'etcd.mvcc.db.total.size_in_bytes' }),
    gauge('etcd_server_quota_backend_bytes', 'byte', 'Backend quota.', { datadog: 'etcd.server.quota_backend.bytes' }),
    count('etcd_network_peer_sent_failures_total', 'message', 'Messages to peers that failed.', { datadog: 'etcd.network.peer.sent_failures.count' }),
  ],
  sources: [
    promGuide({
      exporter: "etcd's metrics endpoint",
      port: 2381,
      job: 'etcd',
      intro: 'Start etcd with --listen-metrics-urls=http://127.0.0.1:2381 (kubeadm sets this) so metrics are served without client certificates.',
    }),
    ddGuide({
      check: 'etcd',
      config: `init_config:

instances:
  - prometheus_url: http://localhost:2381/metrics`,
    }),
    ...fileLogsGuides({ source: 'etcd', paths: ['/var/log/pods/kube-system_etcd-*/etcd/*.log', '/var/log/etcd.log'], service: 'etcd' }),
  ],
  logs: [
    {
      source: 'etcd',
      title: 'Server log (zap JSON)',
      processors: [
        { type: 'json', name: 'Parse JSON', override: false },
        {
          type: 'category',
          name: 'Event',
          target: 'etcd.event',
          rules: [
            { query: '"took too long"', value: 'slow_request' },
            { query: '"elected leader"', value: 'leader_elected' },
            { query: '"lost leader"', value: 'leader_lost' },
            { query: '"database space exceeded"', value: 'quota_exceeded' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        '{"level":"warn","ts":"2024-05-01T12:00:01.123Z","caller":"etcdserver/util.go:170","msg":"apply request took too long","took":"312.94ms","expected-duration":"100ms","prefix":"read-only range ","request":"key:\\"/registry/pods/\\" range_end:\\"/registry/pods0\\" "}',
        '{"level":"info","ts":"2024-05-01T12:00:02.000Z","logger":"raft","caller":"raft/node.go:325","msg":"raft.node: 8e9e05c52164694d elected leader 8e9e05c52164694d at term 7"}',
      ],
      expect: {
        '0': { status: 'warn', message: 'apply request took too long', '@etcd.event': 'slow_request', '@took': '312.94ms' },
        '1': { status: 'info', '@etcd.event': 'leader_elected' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'etcd overview',
      description: 'Leadership, consensus, disk latency and database size per member.',
      vars: ['instance'],
      varMetric: 'etcd_server_has_leader',
      rows: [
        row(
          3,
          qv('Members with a leader', `sum:etcd_server_has_leader${I}`, { precision: 0 }),
          qv('Leader changes', `sum:etcd_server_leader_changes_seen_total${I}.as_count()`, { reducer: 'sum', warn: 1, crit: 3 }),
          qv('WAL fsync p99', `p99:etcd_disk_wal_fsync_duration_seconds${I}`, { unit: 'second', precision: 3, warn: 0.01, crit: 0.05 }),
          qv('Database used', [`max:etcd_mvcc_db_total_size_in_bytes${I}`, `max:etcd_server_quota_backend_bytes${I}`], { formula: 'a / b * 100', unit: 'percent', warn: 70, crit: 90 }),
        ),
        row(
          5,
          ts('Disk latency (p99)', [`p99:etcd_disk_wal_fsync_duration_seconds${I}`, `p99:etcd_disk_backend_commit_duration_seconds${I}`], { unit: 'second', markers: [{ value: 0.01, label: 'fsync target', color: 'amber' }] }),
          ts('Proposals', [`sum:etcd_server_proposals_failed_total${I}.as_count()`, `max:etcd_server_proposals_pending${I}`], { display: 'bars' }),
        ),
        row(
          5,
          ts('Database size by member', `max:etcd_mvcc_db_total_size_in_bytes${I} by {instance}`, { unit: 'byte' }),
          ts('Peer send failures', `sum:etcd_network_peer_sent_failures_total${I} by {instance}.as_count()`, { display: 'bars' }),
        ),
        row(
          5,
          top('Slow requests by prefix', lq('source:etcd @etcd.event:slow_request', { groupBy: ['@prefix'] }), { reducer: 'sum', w: 6 }),
          monitorSummary('etcd', { w: 6 }),
        ),
        row(6, logStream('source:etcd', { title: 'Server log', columns: ['host', 'status', 'etcd.event', 'took'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('no-leader', 'etcd member has no leader', 'min:etcd_server_has_leader{*} by {instance}', {
      critical: 1,
      comparator: '<',
      window: 120,
      multiAlert: true,
      severity: 'critical',
      description: 'The member cannot see a Raft leader; writes through it fail.',
      message: msg('etcd member {{group.instance}} has no leader.', 'Check network partitions and peer connectivity.'),
    }),
    metricMonitor('fsync', 'etcd disk is slow', 'p99:etcd_disk_wal_fsync_duration_seconds{*} by {instance}', {
      critical: 0.05,
      warning: 0.01,
      window: 600,
      multiAlert: true,
      severity: 'high',
      description: 'p99 WAL fsync latency. Above 10 ms etcd starts missing heartbeats.',
      message: msg('p99 WAL fsync on {{group.instance}} is {{value}} s.', 'Move etcd to a dedicated SSD.'),
    }),
    formulaMonitor('db-quota', 'etcd database is close to its quota', ['max:etcd_mvcc_db_total_size_in_bytes{*} by {instance}', 'max:etcd_server_quota_backend_bytes{*} by {instance}'], 'a / b * 100', {
      critical: 90,
      warning: 75,
      multiAlert: true,
      severity: 'high',
      description: 'At 100% etcd raises a NOSPACE alarm and becomes read-only.',
      message: msg('etcd {{group.instance}} uses {{value}}% of its quota.', 'Compact and defragment.'),
    }),
    logMonitor('slow-requests', 'etcd requests are slow', 'source:etcd @etcd.event:slow_request', {
      critical: 50,
      warning: 10,
      recommended: false,
      description: '"apply request took too long" warnings in 5 minutes.',
      message: msg('{{value}} slow etcd requests in 5 minutes.'),
    }),
  ],
  detection: {
    metricPrefixes: { prometheus: ['etcd_'], datadog: ['etcd.'] },
    logSources: ['etcd'],
  },
});
