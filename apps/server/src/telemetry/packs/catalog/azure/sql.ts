import { board, cloudGuide, definePack, dist, logStream, metricMonitor, monitorSummary, msg, qv, row, top, ts } from '../../build';

const F = '{resource_group:$resource_group,parent:$server,name:$database}';
const BY = 'by {parent,name}';
const M = 'azure.sql_servers_databases';

export default definePack({
  id: 'azure-sql',
  name: 'Azure SQL Database',
  version: '1.0.0',
  category: 'azure',
  description: 'CPU, DTU, storage, connections, deadlocks, log and data I/O and worker pressure for Azure SQL databases, plus their diagnostic logs.',
  overview: `Watch every Azure SQL database across its logical servers: CPU and DTU consumption, storage used, successful and failed connections, deadlocks, firewall blocks, log write and data read pressure, worker and session use, and availability.

With the diagnostic settings streamed to Opsvorn, errors, deadlocks, timeouts and blocked processes arrive as logs (source azure.sql, with the database as service), next to the metrics.`,
  logo: { monogram: 'SQL', color: '#0078D4' },
  keywords: ['azure', 'microsoft', 'sql', 'sql database', 'mssql', 'sql server', 'dtu', 'database', 'azure monitor'],
  links: [
    { label: 'Supported metrics for Azure SQL databases', url: 'https://learn.microsoft.com/azure/azure-monitor/reference/supported-metrics/microsoft-sql-servers-databases-metrics' },
    { label: 'Azure SQL diagnostic logs', url: 'https://learn.microsoft.com/azure/azure-sql/database/metrics-diagnostic-telemetry-logging-streaming-export-configure' },
  ],
  metrics: [
    dist(`${M}.cpu_percent`, 'percent', 'CPU used by the database, against its limit.', undefined, true),
    dist(`${M}.dtu_consumption_percent`, 'percent', 'DTU used, against the DTU limit (DTU purchasing model).'),
    dist(`${M}.storage_percent`, 'percent', 'Data space used, against the maximum size.'),
    dist(`${M}.storage`, 'byte', 'Data space used.'),
    dist(`${M}.connection_successful`, 'connection', 'Successful connections.'),
    dist(`${M}.connection_failed`, 'connection', 'Connections that failed with a system error.'),
    dist(`${M}.failed_connections_user_errors`, 'connection', 'Connections that failed with a user error (bad login, missing database).'),
    dist(`${M}.blocked_by_firewall`, 'connection', 'Connections blocked by the server firewall.'),
    dist(`${M}.deadlock`, 'deadlock', 'Deadlocks.'),
    dist(`${M}.log_write_percent`, 'percent', 'Transaction log write throughput, against its limit.'),
    dist(`${M}.physical_data_read_percent`, 'percent', 'Data I/O, against its limit.'),
    dist(`${M}.workers_percent`, 'percent', 'Worker threads in use, against the limit.'),
    dist(`${M}.sessions_percent`, 'percent', 'Sessions in use, against the limit.'),
    dist(`${M}.availability`, 'percent', 'Share of successful connection attempts in the minute (availability SLA).'),
  ],
  sources: [
    cloudGuide({
      provider: 'azure',
      service: 'Azure SQL',
      namespace: 'Microsoft.Sql/servers/databases',
      extra: 'To collect database logs, add a diagnostic setting on each database that streams the Errors, Deadlocks, Timeouts, Blocks and SQLInsights categories to the Opsvorn Event Hub. Logs arrive with source azure.sql and the database name as service.',
    }),
  ],
  dashboards: [
    board({
      title: 'Azure SQL Database overview',
      description: 'Compute, storage, connections and contention of Azure SQL databases.',
      vars: ['resource_group', { name: 'server', tag: 'parent' }, { name: 'database', tag: 'name' }],
      varMetric: `${M}.cpu_percent`,
      rows: [
        row(
          3,
          qv('Average CPU', `avg:${M}.cpu_percent${F}`, { unit: 'percent', warn: 70, crit: 90, sparkline: true }),
          qv('Peak DTU', `max:${M}.dtu_consumption_percent${F}`, { reducer: 'max', unit: 'percent', warn: 80, crit: 95 }),
          qv('Fullest database', `max:${M}.storage_percent${F}`, { reducer: 'last', unit: 'percent', warn: 80, crit: 90 }),
          qv('Deadlocks', `sum:${M}.deadlock${F}`, { reducer: 'sum', precision: 0, warn: 1, crit: 10 }),
        ),
        row(
          5,
          ts('CPU by database', `avg:${M}.cpu_percent${F} ${BY}`, { unit: 'percent', markers: [{ value: 90, label: 'hot', color: 'red' }] }),
          ts('DTU consumption by database', `avg:${M}.dtu_consumption_percent${F} ${BY}`, { unit: 'percent' }),
        ),
        row(
          5,
          ts('Connections', [`sum:${M}.connection_successful${F}`, `sum:${M}.connection_failed${F}`, `sum:${M}.failed_connections_user_errors${F}`, `sum:${M}.blocked_by_firewall${F}`], { display: 'bars', w: 4 }),
          ts('Resource limits (worst database)', [`max:${M}.log_write_percent${F}`, `max:${M}.physical_data_read_percent${F}`, `max:${M}.workers_percent${F}`, `max:${M}.sessions_percent${F}`], { unit: 'percent', w: 4 }),
          ts('Storage used', `max:${M}.storage_percent${F} ${BY}`, { unit: 'percent', w: 4, markers: [{ value: 90, label: 'nearly full', color: 'red' }] }),
        ),
        row(
          5,
          ts('Deadlocks', `sum:${M}.deadlock${F} ${BY}`, { display: 'bars', w: 4 }),
          ts('Availability', `min:${M}.availability${F} ${BY}`, { unit: 'percent', w: 4 }),
          monitorSummary('azure-sql', { w: 4 }),
        ),
        row(
          6,
          top('Busiest databases', `avg:${M}.cpu_percent${F} ${BY}`, { unit: 'percent' }),
          logStream('source:azure.sql', { title: 'Database logs', columns: ['service', 'azure.category', 'error.kind'], w: 8 }),
        ),
      ],
    }),
  ],
  monitors: [
    metricMonitor('cpu-high', 'Azure SQL CPU is high', `avg:${M}.cpu_percent{*} ${BY}`, {
      critical: 90,
      warning: 80,
      window: 900,
      multiAlert: true,
      description: 'Average CPU over 15 minutes, per database.',
      message: msg('Azure SQL database {{group.parent}}/{{group.name}} has averaged {{value}}% CPU for 15 minutes.', 'Check Query Performance Insight for the top queries and missing indexes, or scale up the service objective.'),
    }),
    metricMonitor('storage-full', 'Azure SQL database is nearly full', `max:${M}.storage_percent{*} ${BY}`, {
      critical: 95,
      warning: 85,
      window: 900,
      severity: 'high',
      multiAlert: true,
      description: 'Data space used against the maximum size. A full database rejects inserts and updates.',
      message: msg('Azure SQL database {{group.parent}}/{{group.name}} is {{value}}% full.', 'Raise the maximum size, shrink or archive large tables, or move to a tier with more storage.'),
    }),
    metricMonitor('dtu-high', 'Azure SQL DTU consumption is high', `avg:${M}.dtu_consumption_percent{*} ${BY}`, {
      critical: 95,
      warning: 85,
      window: 900,
      recommended: false,
      multiAlert: true,
      description: 'DTU-model databases near their DTU limit are throttled.',
      message: msg('Azure SQL database {{group.parent}}/{{group.name}} has used {{value}}% of its DTUs for 15 minutes.', 'Tune the heaviest queries or move to a higher service objective.'),
    }),
    metricMonitor('deadlocks', 'Deadlocks in Azure SQL', `sum:${M}.deadlock{*} ${BY}`, {
      critical: 10,
      warning: 1,
      window: 900,
      aggregation: 'sum',
      recommended: false,
      multiAlert: true,
      description: 'Deadlocks over 15 minutes.',
      message: msg('{{value}} deadlocks in Azure SQL database {{group.parent}}/{{group.name}} in 15 minutes.', 'Look at the deadlock graphs in the Deadlocks logs, and make transactions take locks in a consistent order.'),
    }),
    metricMonitor('failed-logins', 'Azure SQL failed connections spiked', `sum:${M}.failed_connections_user_errors{*} ${BY}`, {
      critical: 100,
      warning: 20,
      window: 900,
      aggregation: 'sum',
      recommended: false,
      multiAlert: true,
      description: 'Connections failing with user errors: wrong passwords, expired logins, missing databases. A sudden spike can be a credential-stuffing attempt.',
      message: msg('{{value}} failed connections to {{group.parent}}/{{group.name}} in 15 minutes.', 'Check the client for rotated credentials, and the audit logs for unknown client IPs.'),
    }),
  ],
  detection: {
    cloud: 'azure',
    metricPrefixes: { datadog: ['azure.sql_servers_databases.'] },
    logSources: ['azure.sql'],
  },
});
