import { DD_AGENT_STEP, board, count, definePack, gauge, logMonitor, logStream, lq, metricMonitor, monitorSummary, msg, qv, row, shared, top, ts } from '../../build';

const H = '{host:$host}';

export default definePack({
  id: 'datadog-agent',
  name: 'Datadog Agent',
  version: '1.0.0',
  category: 'observability',
  canonical: 'datadog',
  description: 'Keep existing Datadog Agents and point them at Opsvorn: Agents reporting per host and version, restarts, trace-agent CPU, memory and dropped spans, DogStatsD client drops, and forwarder errors in the Agent log.',
  overview: `Opsvorn accepts the Datadog Agent's metrics (series v1 and v2, sketches), service checks and logs, so a fleet already running the Agent can switch by changing two settings: the API key becomes an Opsvorn ingest key and the intake URL becomes Opsvorn. Integrations configured under conf.d keep working, and their packs (PostgreSQL, Redis, NGINX…) light up as their metrics arrive.

This pack monitors the Agents themselves: which hosts report and on which version, Agents that keep restarting, the trace agent's CPU, memory and dropped spans, DogStatsD packets that client libraries had to drop, and forwarder errors in the Agent log. An Agent that stops reporting pages through the no-data rule on datadog.agent.running.`,
  logo: { monogram: 'DD', color: '#632CA6' },
  keywords: ['datadog', 'datadog agent', 'dogstatsd', 'dd-agent', 'trace agent', 'migration', 'checks', 'agent'],
  links: [
    { label: 'Agent configuration (datadog.yaml)', url: 'https://docs.datadoghq.com/agent/configuration/agent-configuration-files/' },
    { label: 'DogStatsD client telemetry', url: 'https://docs.datadoghq.com/developers/dogstatsd/high_throughput/#client-side-telemetry' },
  ],
  metrics: [
    gauge('datadog.agent.running', null, '1 for every Agent reporting, tagged with its version.', undefined, true),
    count('datadog.agent.started', 'start', 'Agent starts.'),
    gauge('datadog.agent.up.status', null, 'The datadog.agent.up service check (0 OK, 1 warning, 2 critical, 3 unknown).'),
    gauge('datadog.trace_agent.heartbeat', null, '1 for every trace agent running.'),
    gauge('datadog.trace_agent.cpu_percent', 'percent', 'Trace agent CPU, in percent of one core.'),
    gauge('datadog.trace_agent.heap_alloc', 'byte', 'Trace agent heap in use.'),
    count('datadog.trace_agent.receiver.spans_received', 'span', 'Spans the trace agent received from tracers.'),
    count('datadog.trace_agent.receiver.spans_dropped', 'span', 'Spans the trace agent dropped.'),
    count('datadog.trace_agent.receiver.payload_refused', 'payload', 'Tracer payloads refused because the agent was over its limits.'),
    shared(count('datadog.dogstatsd.client.packets_sent', 'packet', 'Packets DogStatsD clients sent, by client.')),
    shared(count('datadog.dogstatsd.client.packets_dropped', 'packet', 'Packets DogStatsD clients dropped (full queue or failed writes).')),
    shared(count('datadog.dogstatsd.client.metrics', 'metric', 'Metrics DogStatsD clients submitted.')),
  ],
  sources: [
    {
      kind: 'datadog-agent',
      title: 'Point existing Agents at Opsvorn',
      scheme: 'datadog',
      steps: [
        DD_AGENT_STEP,
        {
          title: "Ship the Agent's own log (optional)",
          body: 'Add a logs configuration so forwarder and check errors reach the Agent log pipeline.',
          snippet: {
            language: 'yaml',
            code: `# conf.d/datadog_agent.d/conf.yaml
logs:
  - type: file
    path: /var/log/datadog/agent.log
    service: datadog-agent
    source: datadog-agent`,
          },
        },
        {
          title: 'Restart and check the status',
          body: 'The Forwarder section of the status output shows successful transactions to Opsvorn. Hosts appear under Infrastructure within a minute.',
          snippet: { language: 'bash', code: 'sudo systemctl restart datadog-agent && sudo datadog-agent status | sed -n "/Forwarder/,/====/p"' },
        },
      ],
    },
    {
      kind: 'datadog-agent',
      title: 'Kubernetes (Helm)',
      scheme: 'datadog',
      steps: [
        {
          title: 'Install the chart with Opsvorn as the site',
          body: 'Store an Opsvorn ingest key as the API key secret and override the intake URLs. Use a values file for the full set (logs, APM, DogStatsD).',
          snippet: {
            language: 'bash',
            code: `kubectl create secret generic opsvorn-ingest --from-literal api-key={{ingestKey}}
helm upgrade --install datadog-agent datadog/datadog \\
  --set datadog.apiKeyExistingSecret=opsvorn-ingest \\
  --set datadog.logs.enabled=true \\
  --set datadog.dogstatsd.useHostPort=true \\
  --set-string "agents.containers.agent.env[0].name=DD_DD_URL" \\
  --set-string "agents.containers.agent.env[0].value={{baseUrl}}" \\
  --set-string "agents.containers.agent.env[1].name=DD_LOGS_CONFIG_LOGS_DD_URL" \\
  --set-string "agents.containers.agent.env[1].value={{intakeHost}}:{{intakePort}}" \\
  --set-string "agents.containers.agent.env[2].name=DD_LOGS_CONFIG_FORCE_USE_HTTP" \\
  --set-string "agents.containers.agent.env[2].value=true"`,
          },
        },
      ],
    },
  ],
  logs: [
    {
      source: 'datadog-agent',
      title: 'Agent log',
      processors: [
        {
          type: 'grok',
          name: 'Parse',
          rules: ['%{DATA:date} \\| %{WORD:dd_agent.component} \\| %{WORD:level} \\| \\(%{DATA:dd_agent.caller}\\) \\| %{GREEDYDATA:msg}'],
        },
        { type: 'grok', name: 'Check', source: 'msg', rules: ['check:%{NOTSPACE:dd_agent.check} \\| %{GREEDYDATA:msg}'] },
        {
          type: 'category',
          name: 'Event',
          target: 'dd_agent.event',
          rules: [
            { query: '"API Key invalid"', value: 'invalid_api_key' },
            { query: '"Too many errors for endpoint"', value: 'forwarder_errors' },
            { query: '"Error while processing transaction"', value: 'transaction_failed' },
            { query: '"Error running check"', value: 'check_failed' },
            { query: '"Starting Datadog Agent"', value: 'started' },
          ],
        },
        { type: 'status_remapper', name: 'Status', sources: ['level'] },
        { type: 'message_remapper', name: 'Message', sources: ['msg'] },
      ],
      samples: [
        "2024-05-01 12:00:01 UTC | CORE | ERROR | (pkg/forwarder/worker.go:184 in process) | Too many errors for endpoint 'https://opsvorn.example.com/api/v2/series': retrying later",
        '2024-05-01 12:00:02 UTC | CORE | WARN | (pkg/collector/worker/check_logger.go:69 in Error) | check:postgres | Error running check: could not connect to server',
        '2024-05-01 12:00:03 UTC | CORE | INFO | (cmd/agent/subcommands/run/command.go:420 in startAgent) | Starting Datadog Agent v7.54.0',
      ],
      expect: {
        '0': { status: 'error', '@dd_agent.component': 'CORE', '@dd_agent.event': 'forwarder_errors' },
        '1': { status: 'warn', message: 'Error running check: could not connect to server', '@dd_agent.check': 'postgres', '@dd_agent.event': 'check_failed' },
        '2': { status: 'info', '@dd_agent.event': 'started' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Datadog Agent fleet',
      description: 'Agents reporting, versions, restarts, trace agent health and DogStatsD drops.',
      vars: ['host'],
      varMetric: 'datadog.agent.running',
      rows: [
        row(
          3,
          qv('Agents reporting', `sum:datadog.agent.running${H}`, { reducer: 'last' }),
          qv('Agent starts', `sum:datadog.agent.started${H}.as_count()`, { reducer: 'sum', warn: 5 }),
          qv('Spans dropped by trace agents', `sum:datadog.trace_agent.receiver.spans_dropped${H}.as_count()`, { reducer: 'sum', warn: 1, crit: 1000 }),
          qv('DogStatsD packets dropped', `sum:datadog.dogstatsd.client.packets_dropped${H}.as_count()`, { reducer: 'sum', warn: 1, crit: 1000 }),
        ),
        row(
          5,
          ts('Agents by version', `sum:datadog.agent.running${H} by {version}`, { stacked: true }),
          top('Agent starts by host', `sum:datadog.agent.started${H} by {host}.as_count()`, { reducer: 'sum', w: 6 }),
        ),
        row(
          5,
          ts('Trace agent CPU (% of a core)', `max:datadog.trace_agent.cpu_percent${H} by {host}`, { unit: 'percent' }),
          ts('Trace agent heap', `max:datadog.trace_agent.heap_alloc${H} by {host}`, { unit: 'byte' }),
        ),
        row(
          5,
          ts('Spans received and dropped', [`sum:datadog.trace_agent.receiver.spans_received${H}.as_rate()`, `sum:datadog.trace_agent.receiver.spans_dropped${H}.as_rate()`]),
          ts('DogStatsD client packets sent and dropped', [`sum:datadog.dogstatsd.client.packets_sent${H} by {client}.as_rate()`, `sum:datadog.dogstatsd.client.packets_dropped${H} by {client}.as_rate()`]),
        ),
        row(
          5,
          top('Agent log events', lq('source:datadog-agent', { groupBy: ['@dd_agent.event'] }), { reducer: 'sum', w: 4 }),
          monitorSummary('datadog-agent', { w: 8 }),
        ),
        row(6, logStream('source:datadog-agent status:(error OR warn)', { title: 'Agent warnings and errors', columns: ['host', 'status', 'dd_agent.component', 'dd_agent.check', 'dd_agent.event'] })),
      ],
    }),
  ],
  monitors: [
    metricMonitor('agent-down', 'Datadog Agent stopped reporting', 'avg:datadog.agent.running{*} by {host}', {
      critical: 1,
      comparator: '<',
      aggregation: 'max',
      multiAlert: true,
      severity: 'high',
      noData: { action: 'alert', afterSeconds: 600 },
      description: 'Pages when an Agent that was reporting goes silent for 10 minutes.',
      message: msg('The Datadog Agent on {{group.host}} stopped reporting.', 'Check the host is up and `datadog-agent status` shows the forwarder reaching Opsvorn.'),
    }),
    metricMonitor('dogstatsd-drops', 'DogStatsD clients drop packets', 'sum:datadog.dogstatsd.client.packets_dropped{*} by {host,client}.as_count()', {
      critical: 1000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      severity: 'warning',
      description: 'Custom metrics lost in client libraries in 10 minutes: the sender queue is full or the socket write failed.',
      message: msg('{{group.client}} clients on {{group.host}} dropped {{value}} DogStatsD packets.', 'Enable client-side aggregation, use the Unix socket, or raise the buffer pool.'),
    }),
    metricMonitor('spans-dropped', 'Trace agent drops spans', 'sum:datadog.trace_agent.receiver.spans_dropped{*} by {host}.as_count()', {
      critical: 1000,
      warning: 1,
      window: 600,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'Spans the trace agent dropped in 10 minutes, usually because it hit its CPU or memory limit.',
      message: msg('The trace agent on {{group.host}} dropped {{value}} spans.', 'Raise apm_config.max_cpu_percent and max_memory, or lower the sampling rate.'),
    }),
    metricMonitor('restarts', 'Datadog Agent keeps restarting', 'sum:datadog.agent.started{*} by {host}.as_count()', {
      critical: 3,
      window: 3600,
      aggregation: 'sum',
      multiAlert: true,
      recommended: false,
      description: 'More than three Agent starts in an hour.',
      message: msg('The Agent on {{group.host}} started {{value}} times in an hour.', 'Look for crashes or OOM kills of the Agent container.'),
    }),
    logMonitor('forwarder-errors', 'Datadog Agent cannot reach Opsvorn', 'source:datadog-agent @dd_agent.event:(forwarder_errors OR transaction_failed OR invalid_api_key)', {
      critical: 10,
      warning: 1,
      groupBy: ['host'],
      recommended: false,
      description: 'Forwarder errors in the Agent log over 5 minutes: metrics are being buffered or lost.',
      message: msg('{{value}} forwarder errors from the Agent on {{group.host}}.', 'Check dd_url, the ingest key and the network path to Opsvorn.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['datadog.agent.', 'datadog.trace_agent.'] },
    logSources: ['datadog-agent'],
    hostSources: ['datadog-agent'],
  },
});
