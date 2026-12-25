import { board, ctr, ddGuide, definePack, fileLogsGuides, formulaMonitor, gauge, gg, logStream, metricMonitor, monitorSummary, msg, otelGuide, promGuide, qv, rate, row, top, ts } from '../../build';
import { logfmt } from './_logfmt';

const H = '{host:$host}';

export default definePack({
  id: 'docker',
  name: 'Docker',
  version: '1.0.0',
  category: 'containers',
  description: 'Running and stopped containers, CPU, memory against limits, network and block I/O per container and image, plus Docker daemon logs.',
  overview: `See every container on every Docker host: how many are running or stopped, CPU per container, memory against the container limit, network and disk throughput, and CPU throttling. Daemon logs (dockerd, logfmt) are parsed so container kills, health-check failures and storage errors are searchable.

Metrics come from the Datadog Agent docker check, the OpenTelemetry Collector docker_stats receiver or the Docker engine's own Prometheus endpoint.`,
  logo: { monogram: 'Dk', color: '#1D63ED' },
  keywords: ['docker', 'containers', 'dockerd', 'moby', 'compose', 'container runtime'],
  links: [{ label: 'docker_stats receiver', url: 'https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/receiver/dockerstatsreceiver' }],
  tagMap: { otel: { container_name: 'container.name', image_name: 'container.image.name' }, prometheus: { host: 'instance' } },
  metrics: [
    gauge('docker.containers.running', 'container', 'Running containers.', { prometheus: gg('engine_daemon_container_states_containers', 'state:running') }, true),
    gauge('docker.containers.stopped', 'container', 'Stopped containers.', { prometheus: gg('engine_daemon_container_states_containers', 'state:stopped') }),
    gauge('docker.cpu.usage', 'percent', 'CPU used per container, in percent of one core.', { otel: gg('container.cpu.utilization') }, true),
    gauge('docker.mem.rss', 'byte', 'Memory used per container.', { otel: 'container.memory.usage.total' }),
    gauge('docker.mem.limit', 'byte', 'Memory limit per container.', { otel: 'container.memory.usage.limit' }),
    rate('docker.net.bytes_rcvd', 'byte/second', 'Network bytes received.', { otel: ctr('container.network.io.usage.rx_bytes') }),
    rate('docker.net.bytes_sent', 'byte/second', 'Network bytes sent.', { otel: ctr('container.network.io.usage.tx_bytes') }),
    rate('docker.io.read_bytes', 'byte/second', 'Bytes read from block devices.', { otel: ctr('container.blockio.io_service_bytes_recursive', 'operation:read') }),
    rate('docker.io.write_bytes', 'byte/second', 'Bytes written to block devices.', { otel: ctr('container.blockio.io_service_bytes_recursive', 'operation:write') }),
    rate('docker.cpu.throttled', 'period/second', 'CPU periods throttled by the CFS quota.', { otel: ctr('container.cpu.throttling_data.throttled_periods') }),
  ],
  sources: [
    ddGuide({
      check: 'docker',
      intro: 'Mount the Docker socket into the Agent container; the docker check runs automatically.',
      config: `# docker run -d --name dd-agent -v /var/run/docker.sock:/var/run/docker.sock:ro \\
#   -v /proc/:/host/proc/:ro -v /sys/fs/cgroup/:/host/sys/fs/cgroup:ro \\
#   -e DD_API_KEY=<ingest key> -e DD_DD_URL=<Opsvorn address> gcr.io/datadoghq/agent:7
init_config:

instances:
  - url: unix://var/run/docker.sock`,
    }),
    otelGuide({ receiver: 'docker_stats', config: `endpoint: unix:///var/run/docker.sock
collection_interval: 15s` }),
    promGuide({
      exporter: "the Docker engine's metrics endpoint",
      port: 9323,
      job: 'docker',
      intro: 'Add "metrics-addr": "127.0.0.1:9323" to /etc/docker/daemon.json and restart dockerd. The engine reports container states and daemon health; per-container usage needs the Agent or the Collector.',
    }),
    ...fileLogsGuides({ source: 'docker', paths: ['/var/log/docker.log'], service: 'dockerd' }),
  ],
  logs: [
    {
      source: 'docker',
      title: 'Daemon log',
      processors: logfmt('docker'),
      samples: [
        'time="2024-05-01T12:00:01.123456789Z" level=info msg="Container failed to exit within 10s of signal 15 - using the force" container=4f1c2d3e5a6b',
        'time="2024-05-01T12:00:02.000000000Z" level=warning msg="Health check for container 4f1c2d3e5a6b error: context deadline exceeded"',
        'time="2024-05-01T12:00:03.000000000Z" level=error msg="Handler for POST /v1.43/containers/create returned error: no space left on device"',
      ],
      expect: {
        '0': { status: 'info', message: 'Container failed to exit within 10s of signal 15 - using the force', '@docker.container': '4f1c2d3e5a6b' },
        '1': { status: 'warn' },
        '2': { status: 'error' },
      },
    },
  ],
  dashboards: [
    board({
      title: 'Docker overview',
      description: 'Containers, CPU, memory and I/O per host and container.',
      vars: ['host'],
      varMetric: 'docker.containers.running',
      rows: [
        row(
          3,
          qv('Running containers', `sum:docker.containers.running${H}`, { unit: 'container' }),
          qv('Stopped containers', `sum:docker.containers.stopped${H}`, { unit: 'container' }),
          qv('Average container CPU', `avg:docker.cpu.usage${H}`, { unit: 'percent', warn: 70, crit: 90 }),
          qv('Container memory', `sum:docker.mem.rss${H}`, { unit: 'byte' }),
        ),
        row(
          5,
          ts('CPU by container', `avg:docker.cpu.usage${H} by {container_name}`, { unit: 'percent' }),
          ts('Memory by container', `max:docker.mem.rss${H} by {container_name}`, { unit: 'byte', display: 'area', stacked: true }),
        ),
        row(
          5,
          ts('Network', [`sum:docker.net.bytes_rcvd${H}`, `sum:docker.net.bytes_sent${H}`], { unit: 'byte/second' }),
          ts('Block I/O', [`sum:docker.io.read_bytes${H}`, `sum:docker.io.write_bytes${H}`], { unit: 'byte/second' }),
        ),
        row(
          5,
          top('Memory against limit', [`max:docker.mem.rss${H} by {container_name}`, `max:docker.mem.limit${H} by {container_name}`], { formula: 'a / b * 100', unit: 'percent' }),
          top('Most throttled containers', `sum:docker.cpu.throttled${H} by {container_name}`, { unit: 'period/second' }),
          monitorSummary('docker', { w: 4 }),
        ),
        row(6, logStream('source:docker', { title: 'Daemon log', columns: ['host', 'status', 'docker.container'] })),
      ],
    }),
  ],
  monitors: [
    formulaMonitor('memory-limit', 'Container is close to its memory limit', ['max:docker.mem.rss{*} by {host,container_name}', 'max:docker.mem.limit{*} by {host,container_name}'], 'a / b * 100', {
      critical: 95,
      warning: 85,
      multiAlert: true,
      severity: 'high',
      description: 'Memory as a share of the container limit; the kernel kills the container at 100%.',
      message: msg('{{group.container_name}} on {{group.host}} uses {{value}}% of its memory limit.'),
    }),
    metricMonitor('cpu', 'Container CPU is high', 'avg:docker.cpu.usage{*} by {host,container_name}', {
      critical: 95,
      warning: 80,
      window: 600,
      multiAlert: true,
      recommended: false,
      description: 'CPU in percent of one core, averaged over 10 minutes.',
      message: msg('{{group.container_name}} on {{group.host}} uses {{value}}% CPU.'),
    }),
  ],
  detection: {
    metricPrefixes: { datadog: ['docker.'], prometheus: ['engine_daemon_'] },
    logSources: ['docker', 'dockerd'],
  },
});
