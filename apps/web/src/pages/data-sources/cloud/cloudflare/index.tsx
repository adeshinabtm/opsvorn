import { Activity, Gauge, Globe, Percent, ScrollText, Shield, Timer, Zap } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { SegmentedControl } from '../../../../components/form';
import { useTelemetrySetup } from '../../api';
import { KEY_PLACEHOLDER } from '../../guides';
import { SecretSaver } from '../drains/DrainDialogs';
import { DrainsPage } from '../drains/DrainsPage';
import { Callout, Code, Command, Step, Steps, UiPath, withKind } from '../drains/parts';
import { STATUS_CLASS_COLORS, type ConnectProps, type DrainPlatformSpec } from '../drains/spec';

type Dataset = 'http_requests' | 'firewall_events' | 'workers_trace_events' | 'dns_logs';

/** Logpush datasets Opsvorn parses, with the fields it reads (anything else is kept as attributes). */
const DATASETS: Array<{ value: Dataset; label: string; account: boolean; fields: string[] }> = [
  {
    value: 'http_requests',
    label: 'HTTP requests',
    account: false,
    fields: [
      'EdgeStartTimestamp',
      'EdgeEndTimestamp',
      'ZoneName',
      'ClientRequestHost',
      'ClientRequestMethod',
      'ClientRequestURI',
      'EdgeResponseStatus',
      'EdgeResponseBytes',
      'EdgeTimeToFirstByteMs',
      'OriginResponseDurationMs',
      'CacheCacheStatus',
      'ClientIP',
      'ClientCountry',
      'ClientRequestUserAgent',
      'ClientRequestReferer',
      'RayID',
    ],
  },
  {
    value: 'firewall_events',
    label: 'Firewall events',
    account: false,
    fields: [
      'Datetime',
      'Action',
      'Source',
      'Description',
      'RuleID',
      'ClientRequestHost',
      'ClientRequestMethod',
      'ClientRequestPath',
      'ClientRequestQuery',
      'ClientRequestUserAgent',
      'ClientIP',
      'ClientCountry',
      'EdgeResponseStatus',
      'RayID',
      'ZoneName',
    ],
  },
  {
    value: 'workers_trace_events',
    label: 'Workers',
    account: true,
    fields: ['EventTimestampMs', 'ScriptName', 'ScriptVersion', 'Outcome', 'EventType', 'Event', 'Logs', 'Exceptions', 'CPUTimeMs', 'WallTimeMs'],
  },
  {
    value: 'dns_logs',
    label: 'DNS',
    account: false,
    fields: ['Timestamp', 'QueryName', 'QueryType', 'ResponseCode', 'ResponseCached', 'SourceIP', 'ColoCode'],
  },
];

function logpushJob(dataset: (typeof DATASETS)[number], destination: string): string {
  const scope = dataset.account ? 'accounts/$ACCOUNT_ID' : 'zones/$ZONE_ID';
  const fields = dataset.fields.map((f) => `"${f}"`).join(', ');
  return `curl -X POST "https://api.cloudflare.com/client/v4/${scope}/logpush/jobs" \\
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{
    "name": "opsvorn-${dataset.value.replace(/_/g, '-')}",
    "dataset": "${dataset.value}",
    "destination_conf": "${destination}",
    "output_options": {
      "output_type": "ndjson",
      "timestamp_format": "rfc3339",
      "field_names": [${fields}]
    },
    "enabled": true
  }'`;
}

function CloudflareConnect({ drain, url }: ConnectProps) {
  const [value, setValue] = useState<Dataset>('http_requests');
  const dataset = DATASETS.find((d) => d.value === value)!;
  const setup = useTelemetrySetup().data;
  const base = (setup?.baseUrl ?? drain.urlHint.replace(/\/drains\/.*$/, '')).replace(/\/+$/, '');
  return (
    <Steps>
      <Step n={1} title="Pick a dataset">
        <p>Each dataset is one Logpush job with its own destination. Repeat steps 1 and 2 for every dataset you want.</p>
        <SegmentedControl size="sm" className="self-start" options={DATASETS.map((d) => ({ value: d.value, label: d.label }))} value={value} onChange={setValue} />
      </Step>
      <Step n={2} title="Create the Logpush job">
        <p>
          Run this with an API token that has the <UiPath>Logs Write</UiPath> permission. In the dashboard, the same job is created from the{' '}
          {dataset.account ? 'account' : 'zone'}&apos;s <UiPath>Logpush</UiPath> page: <UiPath>Create a Logpush job → HTTP destination</UiPath>, with the
          destination URL from the command.
        </p>
        <Command label={`${dataset.label} (${dataset.account ? 'account' : 'zone'} dataset)`} code={logpushJob(dataset, withKind(url, dataset.value))} />
        {dataset.value === 'workers_trace_events' && (
          <Callout>
            Workers are only included once Logpush is enabled on each script: add <Code>logpush = true</Code> to its <Code>wrangler.toml</Code> and deploy.
          </Callout>
        )}
      </Step>
      <Step n={3} title="Require an Authorization header (optional)">
        <p>
          Append <Code>?header_Authorization=&lt;value&gt;</Code> (URL-encoded) to <Code>destination_conf</Code> so Logpush sends the header, then save the same
          value here.
        </p>
        <SecretSaver drain={drain} field="authorization" />
      </Step>
      <Step n={4} last title="Export Workers traces over OTLP (optional)">
        <p>
          Workers observability can also export spans and logs as OpenTelemetry. In <UiPath>Workers &amp; Pages → Observability → Destinations</UiPath> add
          two OTLP destinations with the header <Code>Authorization: Bearer {KEY_PLACEHOLDER}</Code> (create one under{' '}
          <Link to="/data-sources/keys" className="text-sky-400 hover:underline">
            Ingest keys
          </Link>
          ), then reference them from the Worker:
        </p>
        <Command
          label="wrangler.toml"
          code={`# Destinations: opsvorn-traces → ${base}${setup?.endpoints.otlpTraces ?? '/v1/traces'}
#               opsvorn-logs   → ${base}${setup?.endpoints.otlpLogs ?? '/v1/logs'}
[observability.traces]
enabled = true
destinations = ["opsvorn-traces"]

[observability.logs]
enabled = true
destinations = ["opsvorn-logs"]`}
        />
      </Step>
    </Steps>
  );
}

const OUTCOME_COLORS: Record<string, string> = {
  ok: '#34d399',
  exception: '#fb7185',
  exceededCpu: '#fbbf24',
  exceededMemory: '#f97316',
  canceled: '#a1a1aa',
};

const ACTION_COLORS: Record<string, string> = {
  block: '#fb7185',
  drop: '#f43f5e',
  connectionclose: '#e11d48',
  challenge: '#fbbf24',
  managed_challenge: '#f59e0b',
  jschallenge: '#facc15',
  log: '#a1a1aa',
  skip: '#38bdf8',
  allow: '#34d399',
};

export const CLOUDFLARE_SPEC: DrainPlatformSpec = {
  platform: 'cloudflare',
  label: 'Cloudflare',
  createDescription: 'One drain can receive every Logpush dataset of a zone or account. Logs use the zone or Worker name as the service unless you set one.',
  collects: [
    { icon: <ScrollText />, title: 'HTTP, firewall, Workers and DNS logs', description: 'Every Logpush record, with Cloudflare fields as searchable attributes.' },
    { icon: <Gauge />, title: 'Edge metrics', description: 'Requests by status and cache result, edge TTFB and origin time, firewall actions, DNS queries.' },
    { icon: <Zap />, title: 'Workers', description: 'Invocations by outcome, CPU and wall time, console logs and exceptions.' },
  ],
  namePlaceholder: 'example.com zone',
  servicePlaceholder: 'storefront',
  serviceHint: 'Leave empty to use the zone name, or the script name for Workers.',
  envHint: 'For example production. Applied to every dataset this drain receives.',
  Connect: CloudflareConnect,
  serviceMetric: 'cloudflare.http.requests',
  headline: {
    requests: (f) => `sum:cloudflare.http.requests${f()}.as_count()`,
    errors: (f) => `sum:cloudflare.http.requests${f('status_class:5xx')}.as_count()`,
    latency: (f) => `p95:cloudflare.http.edge_ttfb${f()}`,
    latencyLabel: 'p95 edge TTFB',
  },
  charts: [
    {
      id: 'requests',
      title: 'Requests by status',
      icon: <Activity />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'requests', query: `sum:cloudflare.http.requests${f()} by {status_class}.as_count()` }],
      colors: STATUS_CLASS_COLORS,
    },
    {
      id: 'cache',
      title: 'Cache hit ratio',
      icon: <Percent />,
      hint: 'Share of requests served from the Cloudflare cache (cache status hit).',
      type: 'area',
      unit: 'percent',
      queries: (f) => [
        { name: 'hits', query: `sum:cloudflare.http.requests${f('cache_status:hit')}.as_count()` },
        { name: 'total', query: `sum:cloudflare.http.requests${f()}.as_count()` },
      ],
      formulas: [{ expression: '100 * hits / total', alias: 'Cache hit ratio' }],
      hidden: ['hits', 'total'],
    },
    {
      id: 'latency',
      title: 'Edge TTFB vs origin time (p95)',
      icon: <Timer />,
      queries: (f) => [
        { name: 'edge', query: `p95:cloudflare.http.edge_ttfb${f()}`, label: 'Edge TTFB', color: '#fb923c' },
        { name: 'origin', query: `p95:cloudflare.http.origin_time${f()}`, label: 'Origin', color: '#a78bfa' },
      ],
    },
    {
      id: 'firewall',
      title: 'Firewall events by action',
      icon: <Shield />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'firewall', query: `sum:cloudflare.firewall.events${f()} by {action}.as_count()` }],
      colors: ACTION_COLORS,
    },
    {
      id: 'workers',
      title: 'Worker invocations by outcome',
      icon: <Zap />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'workers', query: `sum:cloudflare.workers.invocations${f()} by {outcome}.as_count()` }],
      colors: OUTCOME_COLORS,
    },
    {
      id: 'dns',
      title: 'DNS queries by response',
      icon: <Globe />,
      type: 'bars',
      stacked: true,
      queries: (f) => [{ name: 'dns', query: `sum:cloudflare.dns.queries${f()} by {response_code}.as_count()` }],
      colors: { NOERROR: '#34d399', NXDOMAIN: '#fbbf24', SERVFAIL: '#fb7185', REFUSED: '#f97316' },
    },
  ],
  changesHint: 'Cloudflare does not send change events through Logpush. Deploys from other platforms and CI show up in Events.',
};

export default function CloudflareSetup() {
  return <DrainsPage spec={CLOUDFLARE_SPEC} />;
}
