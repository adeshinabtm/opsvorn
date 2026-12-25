// Telemetry intake API types shared by the server and the web UI (Data sources pages).
import type { TelemetryRetention, TelemetrySignal } from './telemetry';

/** Where telemetry came from, as tracked by usage accounting. */
export const INTAKE_SOURCES = [
  'otlp',
  'datadog',
  'prometheus',
  'scrape',
  'loki',
  'zipkin',
  'statsd',
  'pyroscope',
  'pprof',
  'fluent',
  'syslog',
  'splunk',
  'elasticsearch',
  'influxdb',
  'graphite',
  'aws',
  'gcp',
  'azure',
  'cloudflare',
  'vercel',
  'heroku',
  'netlify',
  'devtools',
] as const;
export type IntakeSource = (typeof INTAKE_SOURCES)[number];

export const INTAKE_SOURCE_LABELS: Record<IntakeSource, string> = {
  otlp: 'OpenTelemetry (OTLP)',
  datadog: 'Datadog API',
  prometheus: 'Prometheus remote write',
  scrape: 'Prometheus scrape',
  loki: 'Loki push',
  zipkin: 'Zipkin',
  statsd: 'StatsD',
  pyroscope: 'Pyroscope',
  pprof: 'pprof upload',
  fluent: 'Fluent Forward',
  syslog: 'Syslog',
  splunk: 'Splunk HEC',
  elasticsearch: 'Elasticsearch API',
  influxdb: 'InfluxDB line protocol',
  graphite: 'Graphite',
  aws: 'Amazon Web Services',
  gcp: 'Google Cloud',
  azure: 'Microsoft Azure',
  cloudflare: 'Cloudflare',
  vercel: 'Vercel',
  heroku: 'Heroku',
  netlify: 'Netlify',
  devtools: 'Dev tools (CI/CD, source control, flags)',
};

export const TELEMETRY_SIGNALS: TelemetrySignal[] = ['metrics', 'logs', 'spans', 'profiles'];

export interface IngestKey {
  id: string;
  name: string;
  /** First characters of the key, e.g. "vgi_3fQ9xk2a", to recognize it. */
  prefix: string;
  createdBy: { id: string; name: string } | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** Returned once on creation; only the hash is stored. */
export interface CreatedIngestKey {
  key: IngestKey;
  token: string;
}

export interface UsageTotals {
  /** Records received: metric samples, log events or spans. */
  count: number;
  /** Uncompressed payload bytes. */
  bytes: number;
  /** Records dropped as invalid or rejected by storage. */
  rejected: number;
}

export interface UsagePoint extends UsageTotals {
  /** Bucket start, epoch milliseconds. */
  t: number;
}

export interface UsageSeries<K extends string> extends UsageTotals {
  key: K;
  points: UsagePoint[];
}

export interface UsageResponse {
  from: number;
  to: number;
  /** Bucket size in milliseconds (a multiple of one hour). */
  step: number;
  totals: UsageTotals;
  bySignal: Array<UsageSeries<TelemetrySignal>>;
  bySource: Array<UsageSeries<IntakeSource> & { signals: TelemetrySignal[] }>;
}

export interface SourceSummary {
  source: IntakeSource;
  signals: TelemetrySignal[];
  lastSeenAt: string | null;
  /** Records in roughly the last hour (interpolated from hourly buckets). */
  lastHour: number;
  lastDay: number;
  bytesLastDay: number;
  rejectedLastDay: number;
}

export interface RetentionResponse {
  retention: TelemetryRetention;
  defaults: TelemetryRetention;
  limits: Record<keyof TelemetryRetention, [number, number]>;
}

export interface IntakeEndpoints {
  otlpTraces: string;
  otlpMetrics: string;
  otlpLogs: string;
  datadogSeriesV1: string;
  datadogSeriesV2: string;
  datadogLogs: string;
  datadogValidate: string;
  prometheusRemoteWrite: string;
  loki: string;
  zipkin: string;
}

/** Non-HTTP listeners (TCP, UDP, gRPC), each enabled by its own environment variables. */
export const INTAKE_LISTENERS = ['otlpGrpc', 'apmAgent', 'fluent', 'syslog', 'graphite'] as const;
export type IntakeListener = (typeof INTAKE_LISTENERS)[number];

export interface ListenerSetup {
  enabled: boolean;
  /** Bind address; 0.0.0.0 / :: mean "every interface" (clients use the public host name). */
  host: string;
  port: number | null;
  /** Extra ports or transports, e.g. { udp: 514 } for syslog. */
  extra?: Record<string, number | string | boolean | null>;
  tls?: boolean;
  /** Why a configured listener is not running (invalid settings, port already in use...). */
  error?: string;
}

export interface IntakeSetup {
  /** Public base URL of this Opsvorn instance (OPSVORN_BASE_URL). */
  baseUrl: string;
  /** Paths relative to baseUrl. */
  endpoints: IntakeEndpoints;
  statsd: { enabled: boolean; host: string; port: number | null };
  /** Listener settings for the guides; listeners that are not built in yet are absent. */
  listeners: Partial<Record<IntakeListener, ListenerSetup>>;
  limits: { maxBodyBytes: number; maxDecompressedBytes: number };
  /** Every browser origin allowed to send OTLP and logs directly. */
  corsOrigins: string[];
  /** The part of `corsOrigins` that admins manage in the app. */
  browserOrigins: string[];
}

export type ScrapeStatus = 'ok' | 'error';

export interface ScrapeTarget {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  intervalSeconds: number;
  timeoutMs: number;
  tags: Record<string, string>;
  /** Sensitive values are masked; send the mask back unchanged to keep them. */
  headers: Record<string, string>;
  metricPrefix: string | null;
  nextScrapeAt: string | null;
  lastScrapeAt: string | null;
  lastStatus: ScrapeStatus | null;
  lastError: string | null;
  lastDurationMs: number | null;
  lastSampleCount: number | null;
  createdAt: string;
}

export interface ScrapeTargetInput {
  name: string;
  url: string;
  enabled?: boolean;
  intervalSeconds?: number;
  timeoutMs?: number;
  tags?: Record<string, string>;
  headers?: Record<string, string>;
  metricPrefix?: string | null;
}

export const SCRAPE_LIMITS = {
  intervalSeconds: [5, 3600] as [number, number],
  timeoutMs: [500, 60_000] as [number, number],
};

/** Masked header value in scrape target responses. */
export const SECRET_MASK = '••••••••';

export interface ScrapeSamplePreview {
  name: string;
  /** Prometheus type from # TYPE (counter, gauge, histogram, summary, untyped…). */
  type: string;
  labels: Record<string, string>;
  /** As exposed ("0.25", "NaN", "+Inf"). */
  value: string;
}

/** Result of a one-off "test scrape" (nothing is stored). */
export interface ScrapePreview {
  ok: boolean;
  statusCode: number | null;
  durationMs: number;
  bytes: number;
  contentType: string | null;
  /** Sample lines parsed. */
  sampleCount: number;
  /** Metric families (distinct # TYPE / metric names). */
  familyCount: number;
  error: string | null;
  /** Lines that could not be parsed (first few). */
  warnings: string[];
  samples: ScrapeSamplePreview[];
}
