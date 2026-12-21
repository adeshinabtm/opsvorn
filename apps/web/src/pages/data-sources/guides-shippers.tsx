// Get started guides for the log shippers and metric protocols: syslog, Splunk HEC,
// Elasticsearch bulk, InfluxDB line protocol and Graphite.
import type { ListenerSetup } from '@shared/intake';
import { Activity, ChartSpline, Inbox, Router, Search } from 'lucide-react';
import type { GuideContext, Snippet, SourceGuide } from './guides';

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
    return { host: 'vigil.example.com', port: 443, tls: true, path: '' };
  }
}

const addr = (host: string, port: number) => (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`);

interface SocketTarget {
  enabled: boolean;
  host: string;
  /** TCP and UDP port: the listener's, or a suggestion while it is off (null when only TLS is on). */
  port: number | null;
  tlsPort: number | null;
  /** Each message must carry an ingest key (assumed while the listener is off). */
  keyed: boolean;
  auth: string;
  error: string | null;
}

function socketTarget(c: GuideContext, l: ListenerSetup | undefined, port: number, tlsPort: number | null): SocketTarget {
  const enabled = Boolean(l?.enabled);
  const extra = l?.extra ?? {};
  const auth = typeof extra.auth === 'string' ? extra.auth : '';
  const bind = l?.host ?? '';
  return {
    enabled,
    host: enabled && bind && bind !== '0.0.0.0' && bind !== '::' ? bind : publicAddress(c.base).host,
    port: enabled ? (l?.port ?? null) : port,
    tlsPort: enabled ? (typeof extra.tlsPort === 'number' ? extra.tlsPort : null) : tlsPort,
    keyed: !enabled || auth === 'message-key',
    auth,
    error: typeof extra.error === 'string' && extra.error ? extra.error : null,
  };
}

function authSentence(t: SocketTarget, unit: 'message' | 'line', keyEnv: string, perMessage: string): string {
  if (t.auth === 'listener-key') return `Every ${unit} is accepted under the key in ${keyEnv}, so senders do not need one.`;
  if (t.auth === 'open') return `${unit === 'line' ? 'Lines' : 'Messages'} need no key (loopback address, or unauthenticated access allowed); keep the port on a private network.`;
  return perMessage;
}

// ---- syslog

const syslogTarget = (c: GuideContext) => socketTarget(c, c.setup.listeners.syslog, 1514, 6514);

function rsyslogSnippet(t: SocketTarget, key: string): Snippet {
  const tls = t.enabled && t.tlsPort !== null;
  const port = tls ? t.tlsPort : (t.port ?? 1514);
  const sd = t.keyed ? `[vigil key=\\"${key}\\"]` : '%STRUCTURED-DATA%';
  const queue = 'queue.type="LinkedList" queue.size="100000" action.resumeRetryCount="-1"';
  const action = tls
    ? `# TLS needs the rsyslog-gnutls package and a CA file that trusts Opsvorn's certificate
global(DefaultNetstreamDriverCAFile="/etc/ssl/certs/ca-certificates.crt")

action(type="omfwd" target="${t.host}" port="${port}" protocol="tcp" TCP_Framing="octet-counted"
       StreamDriver="gtls" StreamDriverMode="1" StreamDriverAuthMode="x509/name"
       StreamDriverPermittedPeers="${t.host}" template="VigilFormat"
       ${queue})`
    : `action(type="omfwd" target="${t.host}" port="${port}" protocol="tcp" TCP_Framing="octet-counted"
       template="VigilFormat" ${queue})`;
  return {
    label: 'rsyslog',
    hint: 'Save as /etc/rsyslog.d/60-vigil.conf and restart rsyslog. Every message is forwarded as RFC 5424 with octet counting; the queue holds messages while Opsvorn is unreachable.',
    code: `template(name="VigilFormat" type="string"
         string="<%PRI%>1 %TIMESTAMP:::date-rfc3339% %HOSTNAME% %APP-NAME% %PROCID% %MSGID% ${sd}%msg:::sp-if-no-1st-sp%%msg:::drop-last-lf%")

${action}`,
  };
}

function syslogNgSnippet(t: SocketTarget, key: string): Snippet {
  const tls = t.enabled && t.tlsPort !== null;
  const port = tls ? t.tlsPort : (t.port ?? 1514);
  const destination = tls
    ? `destination d_vigil {
  syslog("${t.host}" transport("tls") port(${port})
    tls(ca-file("/etc/ssl/certs/ca-certificates.crt") peer-verify(required-trusted)));
};`
    : `destination d_vigil {
  syslog("${t.host}" transport("tcp") port(${port}));
};`;
  const rewrite = t.keyed ? `rewrite r_vigil_key { set("${key}" value(".SDATA.vigil@32473.key")); };\n\n` : '';
  return {
    label: 'syslog-ng',
    hint: 'Save as /etc/syslog-ng/conf.d/vigil.conf. s_src is the system source on Debian and Ubuntu (s_sys on RHEL). The syslog() driver sends RFC 5424 with octet counting.',
    code: `${rewrite}${destination}

log { source(s_src);${t.keyed ? ' rewrite(r_vigil_key);' : ''} destination(d_vigil); };`,
  };
}

function devicesSnippet(t: SocketTarget): Snippet {
  const port = t.port ?? 1514;
  const hints = [
    t.keyed
      ? 'Devices cannot add an ingest key to their messages: set VIGIL_SYSLOG_INGEST_KEY on the Opsvorn server, or relay through rsyslog or syslog-ng.'
      : 'Most appliances (firewalls, storage, hypervisors) have a remote syslog setting: enter this address and choose TCP where offered.',
  ];
  if (t.port === null) hints.push('This server only accepts TLS; set VIGIL_SYSLOG_PORT=1514 for devices that send plain TCP or UDP.');
  return {
    label: 'Devices',
    hint: hints.join(' '),
    code: `! Cisco IOS / IOS-XE
logging host ${t.host} transport tcp port ${port}
logging trap informational
logging origin-id hostname
service timestamps log datetime msec localtime show-timezone

# Juniper Junos (RFC 5424)
set system syslog host ${t.host} port ${port}
set system syslog host ${t.host} any notice
set system syslog host ${t.host} structured-data

# VMware ESXi
esxcli system syslog config set --loghost='tcp://${addr(t.host, port)}'
esxcli network firewall ruleset set --ruleset-id=syslog --enabled=true
esxcli system syslog reload`,
  };
}

function syslogShellSnippet(t: SocketTarget, key: string): Snippet {
  const sd = t.keyed ? `[vigil key="${key}"]` : '-';
  const line = `printf '<14>1 %s %s demo - - ${sd} Hello from the shell\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(hostname)"`;
  const parts: string[] = [];
  if (t.port !== null) {
    parts.push(`# One RFC 5424 message over TCP (nc -u for UDP)
${line} | nc -w1 ${t.host} ${t.port}`);
    parts.push(`# util-linux logger (Linux)
logger --server ${t.host} --port ${t.port} --tcp --rfc5424${t.keyed ? ` --sd-id vigil@32473 --sd-param 'key="${key}"'` : ''} 'Hello from logger'`);
  }
  if (t.enabled && t.tlsPort !== null) {
    parts.push(`# Over TLS (add -CAfile <ca.pem> when the certificate is self-signed)
${line} | openssl s_client -quiet -no_ign_eof -connect ${addr(t.host, t.tlsPort)}`);
  }
  return { label: 'Shell', code: parts.join('\n\n') };
}

const SYSLOG_GUIDE: SourceGuide = {
  id: 'syslog',
  group: 'logs',
  label: 'Syslog',
  tagline: 'rsyslog, syslog-ng, network devices',
  icon: <Router />,
  signals: ['logs'],
  source: 'syslog',
  usesIngestKey: true,
  intro:
    'Opsvorn runs a syslog listener for RFC 5424 and RFC 3164 messages over UDP, TCP and TLS. Severity sets the status, APP-NAME the service and HOSTNAME the host; structured data becomes syslog.sd.<id>.<param> attributes and JSON message bodies are merged like HTTP logs.',
  notes: (c) => {
    const t = syslogTarget(c);
    const notes: string[] = [];
    if (t.enabled) {
      const where = [t.port !== null ? `${addr(t.host, t.port)} (TCP and UDP)` : null, t.tlsPort !== null ? `${addr(t.host, t.tlsPort)} (TLS)` : null]
        .filter(Boolean)
        .join(' and ');
      notes.push(
        `Listening on ${where}. ${authSentence(
          t,
          'message',
          'VIGIL_SYSLOG_INGEST_KEY',
          'Each message must carry an ingest key: [vigil key="…"] structured data, or the key and a space at the start of an RFC 3164 message text. Messages without a valid key are dropped.',
        )}`,
      );
    } else {
      notes.push(
        'The syslog listener is off. Start the Opsvorn server with VIGIL_SYSLOG_PORT=1514 (TCP and UDP) and VIGIL_SYSLOG_HOST=0.0.0.0 to accept messages from other hosts; for TLS add VIGIL_SYSLOG_TLS_PORT=6514 with VIGIL_SYSLOG_TLS_CERT and VIGIL_SYSLOG_TLS_KEY (PEM or file path).',
        'Messages carry the ingest key as in the snippets, unless the server sets VIGIL_SYSLOG_INGEST_KEY: then every message is accepted under that key, which suits devices that cannot add one.',
      );
    }
    if (t.error) notes.push(`Listener problem: ${t.error}`);
    notes.push(
      'TCP accepts octet counting (RFC 6587) and newline- or NUL-terminated messages. A [vigil env="production" service="api" tags="team:core"] element sets env, service and tags.',
      'The rsyslog, syslog-ng and device configurations follow the vendors’ documentation but were not run against Opsvorn; the shell commands were.',
    );
    return notes;
  },
  endpoints: (c) => {
    const t = syslogTarget(c);
    const rows: Array<{ label: string; url: string }> = [];
    if (t.port !== null) rows.push({ label: 'TCP and UDP', url: addr(t.host, t.port) });
    if (t.tlsPort !== null) rows.push({ label: 'TLS', url: addr(t.host, t.tlsPort) });
    return rows;
  },
  snippets: (c) => {
    const t = syslogTarget(c);
    return [rsyslogSnippet(t, c.key), syslogNgSnippet(t, c.key), devicesSnippet(t), syslogShellSnippet(t, c.key)];
  },
};

// ---- Splunk HEC

const HEC_GUIDE: SourceGuide = {
  id: 'splunk-hec',
  group: 'logs',
  label: 'Splunk HEC',
  tagline: 'Fluent Bit, Vector, Logstash, OTel Collector',
  icon: <Inbox />,
  signals: ['logs', 'metrics'],
  source: 'splunk',
  usesIngestKey: true,
  intro:
    'Opsvorn implements the Splunk HTTP Event Collector API, so anything that sends to HEC can send to Opsvorn: use the Opsvorn URL and an ingest key as the HEC token. JSON events, raw text and metric events are accepted, gzip-compressed or not.',
  notes: () => [
    'sourcetype becomes the log source, host the host and index a tag. Indexed fields named like service, env, version or level set those log fields; the others become tags. The fields of JSON events become attributes.',
    'Metric events ("event": "metric" with metric_name and _value, or metric_name:<name> fields) become gauges. Indexer acknowledgements work: data is stored before Opsvorn answers.',
    'The Fluent Bit, Vector, Logstash and Collector configurations follow each tool’s documentation; check the field names against the version you run.',
  ],
  endpoints: (c) => [
    { label: 'Events', url: `${c.base}/services/collector/event` },
    { label: 'Raw', url: `${c.base}/services/collector/raw` },
    { label: 'Health', url: `${c.base}/services/collector/health` },
  ],
  snippets: (c) => {
    const p = publicAddress(c.base);
    return [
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
  vigil:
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
        label: 'OTel Collector',
        hint: 'The splunk_hec exporter of the Collector contrib distribution, for pipelines that already target Splunk (new pipelines can use OTLP directly).',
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
  label: 'Elasticsearch bulk',
  tagline: 'Filebeat, Fluent Bit, Vector, Logstash',
  icon: <Search />,
  signals: ['logs'],
  source: 'elasticsearch',
  usesIngestKey: true,
  intro:
    'Opsvorn answers the Elasticsearch bulk API under /elasticsearch, so Beats, Logstash, Fluent Bit and Vector ship logs to Opsvorn by pointing their Elasticsearch output at it. Use the ingest key as an API key, or as the password with any user name.',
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
  api_key: "vigil:${c.key}"`,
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
    HTTP_User           vigil
    HTTP_Passwd         ${c.key}
    Index               app-logs
    Suppress_Type_Name  On`,
      },
      {
        label: 'Vector',
        code: `sinks:
  vigil:
    type: elasticsearch
    inputs: [app_logs]
    endpoints: ["${c.base}/elasticsearch"]
    api_version: v8
    bulk:
      index: app-logs
    auth:
      strategy: basic
      user: vigil
      password: ${c.key}
    compression: gzip`,
      },
      {
        label: 'Logstash',
        hint: 'The elasticsearch output; like Beats it defaults to port 9200, so keep the port in hosts.',
        code: `output {
  elasticsearch {
    hosts => ["${origin}${p.path}/elasticsearch"]
    user => "vigil"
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
  label: 'Telegraf / InfluxDB',
  tagline: 'Line protocol, InfluxDB v1 and v2 APIs',
  icon: <Activity />,
  signals: ['metrics'],
  source: 'influxdb',
  usesIngestKey: true,
  intro:
    'Opsvorn accepts InfluxDB line protocol on the v2 (/api/v2/write) and v1 (/write) write APIs, so Telegraf and the InfluxDB client libraries work unchanged. Each numeric field becomes a gauge named <measurement>.<field> (just <measurement> for a field named value), and tags become metric tags.',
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
    {
      label: 'Telegraf',
      hint: 'telegraf.conf with the influxdb_v2 output; the organization and bucket can be any name.',
      code: `[[outputs.influxdb_v2]]
  urls = ["${c.base}"]
  token = "${c.key}"
  organization = "vigil"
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
  username = "vigil"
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

const write = new InfluxDB({ url: '${c.base}', token: '${c.key}' }).getWriteApi('vigil', 'app', 'ms');
write.writePoint(new Point('checkout').tag('region', 'eu-west').intField('orders', 3).floatField('latency_ms', 42.5));
await write.close();`,
    },
  ],
};

// ---- Graphite

const graphiteTarget = (c: GuideContext) => socketTarget(c, c.setup.listeners.graphite, 2003, null);

const GRAPHITE_GUIDE: SourceGuide = {
  id: 'graphite',
  group: 'metrics',
  label: 'Graphite',
  tagline: 'Plaintext protocol: collectd, carbon relays',
  icon: <ChartSpline />,
  signals: ['metrics'],
  source: 'graphite',
  usesIngestKey: true,
  intro:
    'Opsvorn runs a Graphite plaintext listener on TCP and UDP: one "path value timestamp" line per point. Graphite 1.1 tags (path;tag=value) become metric tags, and templates can turn path segments into tags.',
  notes: (c) => {
    const t = graphiteTarget(c);
    const notes: string[] = [];
    if (t.enabled && t.port !== null) {
      notes.push(
        `Listening on ${addr(t.host, t.port)} (TCP and UDP). ${authSentence(
          t,
          'line',
          'VIGIL_GRAPHITE_INGEST_KEY',
          'Each line must start with an ingest key and a dot (<key>.servers.web-1.load 0.42 <timestamp>); lines without a valid key are dropped.',
        )}`,
      );
    } else {
      notes.push(
        'The Graphite listener is off. Start the Opsvorn server with VIGIL_GRAPHITE_PORT=2003 (TCP and UDP) and VIGIL_GRAPHITE_HOST=0.0.0.0 to accept metrics from other hosts.',
        'Lines start with the ingest key as in the snippets, unless the server sets VIGIL_GRAPHITE_INGEST_KEY: then every line is accepted under that key, which suits relays.',
      );
    }
    if (t.error) notes.push(`Listener problem: ${t.error}`);
    const loaded = c.setup.listeners.graphite?.extra?.templates;
    notes.push(
      `Templates in VIGIL_GRAPHITE_TEMPLATES (Telegraf syntax, separated by ";") name metrics from path segments: "servers.* .host.measurement.field*" turns servers.web-1.cpu.user into cpu.user with host:web-1.${
        typeof loaded === 'number' && loaded > 0 ? ` ${loaded} template${loaded === 1 ? '' : 's'} loaded.` : ''
      }`,
      'The collectd and carbon relay configurations follow their documentation but were not run against Opsvorn; the shell commands were.',
    );
    return notes;
  },
  endpoints: (c) => {
    const t = graphiteTarget(c);
    return t.port !== null ? [{ label: 'TCP and UDP', url: addr(t.host, t.port) }] : [];
  },
  snippets: (c) => {
    const t = graphiteTarget(c);
    const port = t.port ?? 2003;
    const prefix = t.keyed ? `${c.key}.` : '';
    return [
      {
        label: 'collectd',
        hint: 'collectd.conf: write_graphite sends every value as a plaintext line.',
        code: `LoadPlugin write_graphite
<Plugin write_graphite>
  <Node "vigil">
    Host "${t.host}"
    Port "${port}"
    Protocol "tcp"
    Prefix "${prefix}collectd."
    StoreRates true
    SeparateInstances true
  </Node>
</Plugin>`,
      },
      {
        label: 'carbon-relay',
        hint: t.keyed
          ? 'carbon.conf [relay] section (Graphite 1.1+). Relays forward lines unchanged, so set VIGIL_GRAPHITE_INGEST_KEY on the Opsvorn server.'
          : 'carbon.conf [relay] section (Graphite 1.1+): forward everything to Opsvorn as plaintext.',
        code: `[relay]
RELAY_METHOD = consistent-hashing
REPLICATION_FACTOR = 1
DESTINATIONS = ${addr(t.host, port)}
DESTINATION_PROTOCOL = line`,
      },
      {
        label: 'carbon-c-relay',
        code: `cluster vigil
    forward
        ${addr(t.host, port)} proto tcp
    ;
${t.keyed ? `rewrite ^(.+)$ into ${c.key}.\\1;\n` : ''}match * send to vigil;`,
      },
      {
        label: 'Shell',
        code: `# One point over TCP (nc -u for UDP)
echo "${prefix}servers.web-1.cpu.user 12.5 $(date +%s)" | nc -w1 ${t.host} ${port}

# Graphite 1.1 tags
echo "${prefix}checkout.orders;env=production;region=eu-west 3 $(date +%s)" | nc -w1 ${t.host} ${port}`,
      },
    ];
  },
};

export const SHIPPERS_GUIDES: SourceGuide[] = [SYSLOG_GUIDE, HEC_GUIDE, ES_GUIDE, INFLUX_GUIDE, GRAPHITE_GUIDE];
