// Get started guides for the log shippers and metric protocols: syslog, Splunk HEC,
// Elasticsearch bulk, InfluxDB line protocol and Graphite.
import { Activity, ChartSpline, Inbox, Router, Search } from 'lucide-react';
import type { GuideContext, SourceGuide } from './guides';

interface PublicAddress {
  host: string;
  port: number;
  tls: boolean;
  /** Path prefix of the base URL ('' at the root). */
  path: string;
}

function publicAddress(base: string): PublicAddress {
  try {
    const u = new URL(base);
    const tls = u.protocol === 'https:';
    return {
      host: u.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: u.port ? Number(u.port) : tls ? 443 : 80,
      tls,
      path: u.pathname.replace(/\/+$/, ''),
    };
  } catch {
    return { host: 'opsvorn.example.com', port: 443, tls: true, path: '' };
  }
}

const addr = (host: string, port: number) => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

export const otelLogs = (c: GuideContext) => ({
  label: 'OpenTelemetry Collector',
  hint: 'Recommended for new pipelines: forward file logs with OTLP instead of the compatible protocol.',
  code: `receivers:
  filelog:
    include: [/var/log/app/*.log]

exporters:
  otlphttp/opsvorn:
    endpoint: ${c.base}
    headers:
      Authorization: "Bearer ${c.key}"

service:
  pipelines:
    logs:
      receivers: [filelog]
      exporters: [otlphttp/opsvorn]`,
});

const otelMetrics = (c: GuideContext) => ({
  label: 'OpenTelemetry Collector',
  hint: 'Recommended for new hosts: collect CPU, memory and disk metrics and send them with OTLP.',
  code: `receivers:
  hostmetrics:
    collection_interval: 30s
    scrapers:
      cpu: {}
      memory: {}
      disk: {}

exporters:
  otlphttp/opsvorn:
    endpoint: ${c.base}
    headers:
      Authorization: "Bearer ${c.key}"

service:
  pipelines:
    metrics:
      receivers: [hostmetrics]
      exporters: [otlphttp/opsvorn]`,
});

// ---- syslog

const SYSLOG_GUIDE: SourceGuide = {
  id: 'syslog',
  group: 'logs',
  label: 'Syslog',
  tagline: 'rsyslog, syslog-ng, network devices',
  icon: <Router />,
  signals: ['logs'],
  source: 'syslog',
  usesIngestKey: true,
  agent: ['OPSVORN_SYSLOG_PORT=514'],
  intro:
    'rsyslog, syslog-ng and network devices send to the Opsvorn Agent, which forwards their messages to your workspace over HTTPS. Severity sets the status, the program name the service, and the sender the host.',
  notes: () => [
    'To collect what a Linux host itself logs you need no syslog setup: turn on “Collect the system journal” when you install the agent.',
    'Both syslog formats (RFC 5424 and RFC 3164) are accepted over TCP and UDP. Messages in JSON are split into fields.',
  ],
  endpoints: () => [{ label: 'TCP and UDP', url: '127.0.0.1:514' }],
  snippets: () => [
    {
      label: 'rsyslog',
      hint: 'Save as /etc/rsyslog.d/60-opsvorn.conf on the machine that runs the agent, then restart rsyslog. The queue holds messages while the agent restarts.',
      code: `action(type="omfwd" target="127.0.0.1" port="514" protocol="tcp"
       TCP_Framing="octet-counted" template="RSYSLOG_SyslogProtocol23Format"
       queue.type="LinkedList" queue.size="100000" action.resumeRetryCount="-1")`,
    },
    {
      label: 'syslog-ng',
      hint: 'Save as /etc/syslog-ng/conf.d/opsvorn.conf, then restart syslog-ng. s_src is the system source on Debian and Ubuntu; on Red Hat it is s_sys.',
      code: `destination d_opsvorn { syslog("127.0.0.1" transport("tcp") port(514)); };
log { source(s_src); destination(d_opsvorn); };`,
    },
    {
      label: 'Devices',
      hint: 'Devices send to a machine that runs the agent, here 10.0.0.10. Add OPSVORN_LISTEN_HOST=0.0.0.0 when you install the agent there. All its ports then answer other machines, so let your firewall admit only the devices.',
      code: `! Cisco IOS / IOS-XE
logging host 10.0.0.10 transport tcp port 514
logging trap informational
logging origin-id hostname
service timestamps log datetime msec localtime show-timezone

# Juniper Junos (RFC 5424)
set system syslog host 10.0.0.10 port 514
set system syslog host 10.0.0.10 any notice
set system syslog host 10.0.0.10 structured-data

# VMware ESXi
esxcli system syslog config set --loghost='tcp://10.0.0.10:514'
esxcli network firewall ruleset set --ruleset-id=syslog --enabled=true
esxcli system syslog reload`,
    },
    {
      label: 'Shell',
      hint: 'Sends one message, to try the connection.',
      code: `logger --server 127.0.0.1 --port 514 --tcp --rfc5424 --tag checkout 'Hello from the shell'`,
    },
  ],
};

// ---- Splunk HEC

const HEC_GUIDE: SourceGuide = {
  id: 'splunk-hec',
  group: 'logs',
  compatibility: true,
  label: 'Splunk HEC',
  tagline: 'OpenTelemetry Collector, Fluent Bit, Vector, Logstash',
  icon: <Inbox />,
  signals: ['logs', 'metrics'],
  source: 'splunk',
  usesIngestKey: true,
  intro:
    'Use the Opsvorn Agent or OpenTelemetry for new pipelines. For existing senders, Opsvorn implements the Splunk HTTP Event Collector API: use the Opsvorn URL and an ingest key as the HEC token. JSON events, raw text and metric events are accepted, gzip-compressed or not.',
  notes: () => [
    'sourcetype becomes the log source, host the host and index a tag. Indexed fields named like service, env, version or level set those log fields; the others become tags. The fields of JSON events become attributes.',
    'Metric events ("event": "metric" with metric_name and _value, or metric_name:<name> fields) become gauges. Indexer acknowledgements work: data is stored before Opsvorn answers.',
    'The OpenTelemetry Collector, Fluent Bit, Vector and Logstash configurations follow each tool’s documentation; check the field names against the version you run.',
  ],
  endpoints: (c) => [
    { label: 'Events', url: `${c.base}/services/collector/event` },
    { label: 'Raw', url: `${c.base}/services/collector/raw` },
    { label: 'Health', url: `${c.base}/services/collector/health` },
  ],
  snippets: (c) => {
    const p = publicAddress(c.base);
    return [
      otelLogs(c),
      {
        label: 'Fluent Bit',
        hint: 'fluent-bit.conf (the output sends to /services/collector/event).',
        code: `[OUTPUT]
    Name              splunk
    Match             *
    Host              ${p.host}
    Port              ${p.port}
    TLS               ${p.tls ? 'On' : 'Off'}
    Splunk_Token      ${c.key}
    Event_Sourcetype  app
    Compress          gzip`,
      },
      {
        label: 'Vector',
        hint: 'vector.yaml. Health checks and indexer acknowledgements work as with Splunk.',
        code: `sinks:
  opsvorn:
    type: splunk_hec_logs
    inputs: [app_logs]
    endpoint: ${c.base}
    default_token: ${c.key}
    sourcetype: app
    compression: gzip
    encoding:
      codec: json`,
      },
      {
        label: 'Logstash',
        hint: 'The http output; mapping builds one HEC event per Logstash event (missing fields are sent as the literal %{…}).',
        code: `output {
  http {
    url => "${c.base}/services/collector/event"
    http_method => "post"
    format => "json_batch"
    headers => { "Authorization" => "Splunk ${c.key}" }
    mapping => {
      "event" => "%{message}"
      "host" => "%{[host][name]}"
      "sourcetype" => "logstash"
    }
  }
}`,
      },
      {
        label: 'Compatible Collector exporter',
        hint: 'The splunk_hec exporter of the Collector contrib distribution, only for existing pipelines that target HEC.',
        code: `exporters:
  splunk_hec:
    endpoint: ${c.base}/services/collector
    token: ${c.key}
    source: otel
    sourcetype: otel

service:
  pipelines:
    logs:
      receivers: [filelog]
      exporters: [splunk_hec]
    metrics:
      receivers: [hostmetrics]
      exporters: [splunk_hec]`,
      },
      {
        label: 'curl',
        code: `curl "${c.base}/services/collector/event" \\
  -H "Authorization: Splunk ${c.key}" \\
  -d '{"event": {"message": "Payment captured", "level": "info", "amount": 42.5},
       "sourcetype": "payments", "host": "web-1",
       "fields": {"service": "payments", "env": "production"}}'

# Raw text: one event per line
printf 'deploy started\\ndeploy finished\\n' | curl "${c.base}/services/collector/raw?sourcetype=deploy&host=ci-1" \\
  -H "Authorization: Splunk ${c.key}" --data-binary @-`,
      },
    ];
  },
};

// ---- Elasticsearch

const ES_GUIDE: SourceGuide = {
  id: 'elasticsearch',
  group: 'logs',
  compatibility: true,
  label: 'Elasticsearch bulk',
  tagline: 'Filebeat, Fluent Bit, Vector, Logstash',
  icon: <Search />,
  signals: ['logs'],
  source: 'elasticsearch',
  usesIngestKey: true,
  intro:
    'Use the Opsvorn Agent or OpenTelemetry for new log pipelines. For existing senders, Opsvorn answers the Elasticsearch bulk API under /elasticsearch: point the Elasticsearch output of Beats, Logstash, Fluent Bit or Vector at it. Use the ingest key as an API key, or as the password with any user name.',
  notes: () => [
    'ECS and common fields map to log fields (message, @timestamp, log.level, service.name, service.environment, host.name, trace.id); labels, tags and Kubernetes metadata become tags; everything else becomes attributes. event.dataset, or the index name without dates and versions, becomes the source.',
    'Startup calls (version, license, index templates, ILM policies) get Elasticsearch-shaped answers, so outputs start without extra settings. Searches return no hits: query the logs in Opsvorn.',
    'The Filebeat, Fluent Bit, Vector and Logstash configurations follow each tool’s documentation; check the option names against the version you run.',
  ],
  endpoints: (c) => [
    { label: 'Elasticsearch URL', url: `${c.base}/elasticsearch` },
    { label: 'Bulk API', url: `${c.base}/elasticsearch/_bulk` },
  ],
  snippets: (c) => {
    const p = publicAddress(c.base);
    const origin = `${p.tls ? 'https' : 'http'}://${addr(p.host, p.port)}`;
    return [
      otelLogs(c),
      {
        label: 'Filebeat',
        hint: 'filebeat.yml. Beats need the port in hosts (they default to 9200).',
        code: `filebeat.inputs:
  - type: filestream
    id: app
    paths: [/var/log/app/*.log]

output.elasticsearch:
  hosts: ["${origin}"]
  path: "${p.path}/elasticsearch"
  api_key: "opsvorn:${c.key}"`,
      },
      {
        label: 'Fluent Bit',
        code: `[OUTPUT]
    Name                es
    Match               *
    Host                ${p.host}
    Port                ${p.port}
    Path                ${p.path}/elasticsearch
    TLS                 ${p.tls ? 'On' : 'Off'}
    HTTP_User           opsvorn
    HTTP_Passwd         ${c.key}
    Index               app-logs
    Suppress_Type_Name  On`,
      },
      {
        label: 'Vector',
        code: `sinks:
  opsvorn:
    type: elasticsearch
    inputs: [app_logs]
    endpoints: ["${c.base}/elasticsearch"]
    api_version: v8
    bulk:
      index: app-logs
    auth:
      strategy: basic
      user: opsvorn
      password: ${c.key}
    compression: gzip`,
      },
      {
        label: 'Logstash',
        hint: 'The elasticsearch output; like Beats it defaults to port 9200, so keep the port in hosts.',
        code: `output {
  elasticsearch {
    hosts => ["${origin}${p.path}/elasticsearch"]
    user => "opsvorn"
    password => "${c.key}"
    index => "app-logs"
    data_stream => false
    ilm_enabled => false
    manage_template => false
  }
}`,
      },
      {
        label: 'curl',
        code: `printf '%s\\n' \\
  '{"create": {"_index": "app-logs"}}' \\
  '{"@timestamp": "'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'", "message": "Order 1042 shipped", "log.level": "info", "service.name": "checkout", "host.name": "web-1"}' \\
  | curl -X POST "${c.base}/elasticsearch/_bulk" \\
      -H "Authorization: ApiKey ${c.key}" \\
      -H "content-type: application/x-ndjson" \\
      --data-binary @-`,
      },
    ];
  },
};

// ---- InfluxDB line protocol

const INFLUX_GUIDE: SourceGuide = {
  id: 'influxdb',
  group: 'metrics',
  compatibility: true,
  label: 'Telegraf / InfluxDB',
  tagline: 'Line protocol, InfluxDB v1 and v2 APIs',
  icon: <Activity />,
  signals: ['metrics'],
  source: 'influxdb',
  usesIngestKey: true,
  intro:
    'Use the Opsvorn Agent or OpenTelemetry for new host metrics. For existing senders, Opsvorn accepts InfluxDB line protocol on the v2 (/api/v2/write) and v1 (/write) write APIs, so Telegraf and the InfluxDB client libraries work unchanged. Each numeric field becomes a gauge named <measurement>.<field> (just <measurement> for a field named value), and tags become metric tags.',
  notes: () => [
    'Authenticate with Authorization: Token <key> (v2), or the u/p query parameters or basic auth (v1). The bucket or database name is kept as the db tag; the org is ignored.',
    'Booleans are stored as 0 and 1; string fields are skipped. Lines that do not parse are reported InfluxDB-style (partial write), and the valid lines of the batch are kept.',
    'Every endpoint is also served under /influxdb (for example /influxdb/api/v2/write) for proxies that route by prefix.',
  ],
  endpoints: (c) => [
    { label: 'v2 write', url: `${c.base}/api/v2/write` },
    { label: 'v1 write', url: `${c.base}/write` },
  ],
  snippets: (c) => [
    otelMetrics(c),
    {
      label: 'Telegraf',
      hint: 'telegraf.conf with the influxdb_v2 output; the organization and bucket can be any name.',
      code: `[[outputs.influxdb_v2]]
  urls = ["${c.base}"]
  token = "${c.key}"
  organization = "opsvorn"
  bucket = "telegraf"

[[inputs.cpu]]
  percpu = false
[[inputs.mem]]
[[inputs.disk]]
  ignore_fs = ["tmpfs", "devtmpfs", "overlay"]`,
    },
    {
      label: 'Telegraf (v1)',
      hint: 'The InfluxDB 1.x output, for older Telegraf configurations.',
      code: `[[outputs.influxdb]]
  urls = ["${c.base}"]
  database = "telegraf"
  username = "opsvorn"
  password = "${c.key}"
  skip_database_creation = true`,
    },
    {
      label: 'curl',
      code: `curl -X POST "${c.base}/api/v2/write?bucket=demo&precision=s" \\
  -H "Authorization: Token ${c.key}" \\
  --data-binary "checkout,host=web-1,region=eu-west orders=3i,latency_ms=42.5 $(date +%s)"`,
    },
    {
      label: 'Node.js',
      hint: 'Using @influxdata/influxdb-client; the other InfluxDB client libraries work the same way.',
      code: `import { InfluxDB, Point } from '@influxdata/influxdb-client';

const write = new InfluxDB({ url: '${c.base}', token: '${c.key}' }).getWriteApi('opsvorn', 'app', 'ms');
write.writePoint(new Point('checkout').tag('region', 'eu-west').intField('orders', 3).floatField('latency_ms', 42.5));
await write.close();`,
    },
  ],
};

// ---- Graphite

const GRAPHITE_GUIDE: SourceGuide = {
  id: 'graphite',
  group: 'metrics',
  label: 'Graphite',
  tagline: 'Plaintext protocol: collectd, carbon relays',
  icon: <ChartSpline />,
  signals: ['metrics'],
  source: 'graphite',
  usesIngestKey: true,
  agent: ['OPSVORN_GRAPHITE_PORT=2003', 'OPSVORN_GRAPHITE_TEMPLATES=collectd.* .host.measurement.field*;servers.* .host.measurement.field*'],
  intro:
    'collectd, carbon relays and scripts send Graphite lines ("path value timestamp") to the Opsvorn Agent, which forwards them to your workspace over HTTPS. Graphite tags (path;tag=value) become metric tags.',
  notes: () => [
    'Templates turn parts of a path into tags. With the ones above, servers.web-1.cpu.user becomes the metric cpu.user with the tag host:web-1. Separate templates with a semicolon; paths without a matching template keep their full name.',
    'Senders on other machines need OPSVORN_LISTEN_HOST=0.0.0.0 as well. All ports of the agent then answer other machines, so let your firewall admit only the senders.',
  ],
  endpoints: () => [{ label: 'TCP and UDP', url: '127.0.0.1:2003' }],
  snippets: () => [
    {
      label: 'collectd',
      hint: 'Add to collectd.conf, then restart collectd. It sends every value it collects.',
      code: `LoadPlugin write_graphite
<Plugin write_graphite>
  <Node "opsvorn">
    Host "127.0.0.1"
    Port "2003"
    Protocol "tcp"
    Prefix "collectd."
    StoreRates true
    SeparateInstances true
  </Node>
</Plugin>`,
    },
    {
      label: 'carbon-relay',
      hint: 'The [relay] section of carbon.conf (Graphite 1.1 or newer). Carbon uses port 2003 itself, so install the agent with OPSVORN_GRAPHITE_PORT=2103.',
      code: `[relay]
RELAY_METHOD = consistent-hashing
REPLICATION_FACTOR = 1
DESTINATIONS = 127.0.0.1:2103
DESTINATION_PROTOCOL = line`,
    },
    {
      label: 'carbon-c-relay',
      hint: 'The relay uses port 2003 itself, so install the agent with OPSVORN_GRAPHITE_PORT=2103.',
      code: `cluster opsvorn
    forward
        127.0.0.1:2103 proto tcp
    ;
match * send to opsvorn;`,
    },
    {
      label: 'Shell',
      code: `echo "servers.web-1.cpu.user 12.5 $(date +%s)" | nc -w1 127.0.0.1 2003

# With Graphite tags
echo "checkout.orders;env=production;region=eu-west 3 $(date +%s)" | nc -w1 127.0.0.1 2003`,
    },
  ],
};

export const SHIPPERS_GUIDES: SourceGuide[] = [SYSLOG_GUIDE, HEC_GUIDE, ES_GUIDE, INFLUX_GUIDE, GRAPHITE_GUIDE];
