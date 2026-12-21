import { board, cloudGuide, count, definePack, formulaMonitor, gauge, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{project_id:$project,database_id:$database}';
const BY = 'by {database_id}';
const M = 'gcp.cloudsql.database';

export default definePack({
  id: 'gcp-cloudsql',
  name: 'Google Cloud SQL',
  version: '1.0.0',
  category: 'gcp',
  description: 'Availability, CPU, memory, disk, connections, replica lag and transactions for Cloud SQL for PostgreSQL and MySQL.',
  overview: `Managed database health without database credentials: whether each instance is up, CPU, memory and disk utilization, disk bytes against the quota, connections, replica lag, PostgreSQL transactions and deadlocks and MySQL queries.

The recommended monitors page when an instance is down and before its disk fills up. Install the PostgreSQL or MySQL pack alongside for query-level metrics from inside the database.`,
  logo: { monogram: 'SQL', color: '#4285F4' },
  keywords: ['gcp', 'google cloud', 'cloud sql', 'postgresql', 'postgres', 'mysql', 'database', 'cloud monitoring'],
  links: [{ label: 'Cloud SQL metrics', url: 'https://cloud.google.com/sql/docs/postgres/admin-api/metrics' }],
  metrics: [
    gauge(`${M}.cpu.utilization`, 'fraction', 'CPU in use as a share of the reserved CPU (0 to 1).', undefined, true),
    gauge(`${M}.memory.utilization`, 'fraction', 'Memory in use as a share of the instance memory (0 to 1).'),
    gauge(`${M}.disk.utilization`, 'fraction', 'Disk in use as a share of the disk quota (0 to 1).'),
    gauge(`${M}.disk.bytes_used`, 'byte', 'Data on disk.'),
    gauge(`${M}.disk.quota`, 'byte', 'Maximum data disk size.'),
    gauge(`${M}.up`, null, '1 when the instance is up.'),
    gauge(`${M}.replication.replica_lag`, 'second', 'How far a read replica is behind its primary.'),
    gauge(`${M}.postgresql.num_backends`, 'connection', 'Connections to the PostgreSQL instance.'),
    gauge(`${M}.network.connections`, 'connection', 'Connections to the MySQL instance.'),
    count(`${M}.postgresql.transaction_count`, 'transaction', 'PostgreSQL transactions committed and rolled back.'),
    count(`${M}.postgresql.deadlock_count`, 'deadlock', 'PostgreSQL deadlocks.'),
    count(`${M}.mysql.queries`, 'query', 'Statements run by MySQL.'),
  ],
  sources: [
    cloudGuide({
      provider: 'gcp',
      service: 'Cloud SQL',
      namespace: 'cloudsql.googleapis.com',
      extra: 'Route the database logs (postgres.log, mysql error log) to the Pub/Sub log sink; they arrive with source gcp.cloudsql_database.',
    }),
  ],
  dashboards: [
    board({
      title: 'Google Cloud SQL overview',
      description: 'Availability, resources, connections and replication for Cloud SQL instances.',
      vars: [{ name: 'project', tag: 'project_id' }, { name: 'database', tag: 'database_id' }],
      varMetric: `${M}.cpu.utilization`,
      rows: [
        row(
          3,
          qv('Instances down', `count_nonzero(1 - min:${M}.up${F} ${BY})`, { reducer: 'last', precision: 0, crit: 1 }),
          qv('Average CPU', `avg:${M}.cpu.utilization${F}`, { unit: 'fraction', warn: 0.8, crit: 0.9, sparkline: true }),
          qv('Fullest disk', `max:${M}.disk.utilization${F}`, { reducer: 'last', unit: 'fraction', warn: 0.8, crit: 0.9 }),
          qv('Worst replica lag', `max:${M}.replication.replica_lag${F}`, { reducer: 'max', unit: 'second', warn: 60, crit: 300 }),
        ),
        row(
          5,
          ts('CPU by instance', `avg:${M}.cpu.utilization${F} ${BY}`, { unit: 'fraction' }),
          ts('Memory by instance', `avg:${M}.memory.utilization${F} ${BY}`, { unit: 'fraction' }),
        ),
        row(
          5,
          ts('Disk used and quota', [`max:${M}.disk.bytes_used${F} ${BY}`, `max:${M}.disk.quota${F} ${BY}`], { unit: 'byte', w: 4 }),
          ts('Connections', [`avg:${M}.postgresql.num_backends${F} ${BY}`, `avg:${M}.network.connections${F} ${BY}`], { unit: 'connection', w: 4 }),
          ts('Replica lag', `max:${M}.replication.replica_lag${F} ${BY}`, { unit: 'second', w: 4 }),
        ),
        row(
          5,
          ts('Transactions and queries', [`sum:${M}.postgresql.transaction_count${F}.as_rate()`, `sum:${M}.mysql.queries${F}.as_rate()`], { w: 4 }),
          ts('Deadlocks', `sum:${M}.postgresql.deadlock_count${F} ${BY}`, { display: 'bars', w: 4 }),
          monitorSummary('gcp-cloudsql', { w: 4 }),
        ),
        row(
          6,
          top('Fullest disks', `max:${M}.disk.utilization${F} ${BY}`, { reducer: 'last', unit: 'fraction', w: 4 }),
          logStream('source:gcp.cloudsql_database', { title: 'Database logs', columns: ['host'], w: 8 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('down', 'Cloud SQL instance is down', `min:${M}.up{*} ${BY}`, {
      critical: 1,
      comparator: '<',
      window: 300,
      aggregation: 'max',
      severity: 'critical',
      multiAlert: true,
      description: 'The instance has reported down for 5 minutes.',
      message: msg('Cloud SQL instance {{group.database_id}} is down.', 'Check the instance operations and logs in the Cloud console: maintenance, a failover, a full disk or an out-of-memory restart.'),
    }),
    formulaMonitor('disk-full', 'Cloud SQL disk is filling up', [`max:${M}.disk.utilization{*} ${BY}`], 'a * 100', {
      critical: 90,
      warning: 80,
      window: 900,
      severity: 'high',
      multiAlert: true,
      description: 'Disk in use as a share of the quota. A full disk stops writes.',
      message: msg('Cloud SQL instance {{group.database_id}} has used {{value}}% of its disk.', 'Turn on automatic storage increase or grow the disk, and look for bloat, old binary logs or temporary files.'),
    }),
    formulaMonitor('cpu-high', 'Cloud SQL CPU is high', [`avg:${M}.cpu.utilization{*} ${BY}`], 'a * 100', {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'Average CPU utilization over 15 minutes.',
      message: msg('Cloud SQL instance {{group.database_id}} has averaged {{value}}% CPU.', 'Find the expensive queries with Query Insights, or move to a larger tier.'),
    }),
    metricMonitor('replica-lag', 'Cloud SQL replica is lagging', `max:${M}.replication.replica_lag{*} ${BY}`, {
      critical: 300,
      warning: 60,
      window: 600,
      recommended: false,
      multiAlert: true,
      description: 'A read replica is more than 5 minutes behind its primary.',
      message: msg('Replica {{group.database_id}} is {{value}} seconds behind its primary.', 'Long transactions on the primary or an undersized replica slow replay down.'),
    }),
    formulaMonitor('memory-high', 'Cloud SQL memory is high', [`avg:${M}.memory.utilization{*} ${BY}`], 'a * 100', {
      critical: 95,
      warning: 90,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'Memory in use as a share of the instance memory.',
      message: msg('Cloud SQL instance {{group.database_id}} uses {{value}}% of its memory.', 'Lower the connection count or the memory settings, or move to a larger tier before the instance restarts out of memory.'),
    }),
  ],
  detection: {
    cloud: 'gcp',
    metricPrefixes: { datadog: ['gcp.cloudsql.'] },
    logSources: ['gcp.cloudsql_database'],
  },
});
