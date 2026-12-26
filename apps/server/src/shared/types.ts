// Types shared by the server and the web UI. Keep this file free of Node-only imports.
import type { QueryEvaluationDetails } from './monitorquery';
import type { MobileTestConfig } from './mobiletest';
import type { ApiConfig, BrowserConfig } from './synthetics';
export * from './mobiletest';
export * from './synthetics';

/** Protocol checks: fields, help and defaults are declared in shared/protocols.ts. */
export const PROTOCOL_TYPES = [
  'grpc',
  'websocket',
  'udp',
  'ntp',
  'smtp',
  'imap',
  'pop3',
  'ssh',
  'ftp',
  'ldap',
  'snmp',
  'radius',
  'docker',
  'postgres',
  'mysql',
  'mssql',
  'mongodb',
  'redis',
  'kafka',
  'rabbitmq',
  'mqtt',
  'steam',
  'minecraft',
] as const;
export type ProtocolType = (typeof PROTOCOL_TYPES)[number];

/** Synthetic and uptime checks first, then telemetry monitors (shared/monitorquery.ts). */
export const MONITOR_TYPES = ['http', 'tcp', 'dns', 'ping', 'tls', 'heartbeat', 'api', 'browser', 'mobile', ...PROTOCOL_TYPES, 'plugin', 'metric', 'log', 'apm', 'event', 'error_tracking', 'composite'] as const;
export type MonitorType = (typeof MONITOR_TYPES)[number];
export const SYNTHETIC_TEST_TYPES = ['api', 'browser', 'mobile'] as const;
export type SyntheticTestType = (typeof SYNTHETIC_TEST_TYPES)[number];
export const isSyntheticTestType = (type: string): type is SyntheticTestType => (SYNTHETIC_TEST_TYPES as readonly string[]).includes(type);

export type MonitorStatus = 'pending' | 'up' | 'down' | 'degraded' | 'paused' | 'maintenance';
export type ResultStatus = 'up' | 'down';
export type Severity = 'critical' | 'high' | 'warning' | 'info';
export type AlertStatus = 'triggered' | 'acknowledged' | 'resolved';
export type Role = 'owner' | 'admin' | 'responder' | 'viewer';
export const ROLE_RANK: Record<Role, number> = { viewer: 0, responder: 1, admin: 2, owner: 3 };

export type AssertionSource = 'status' | 'header' | 'body' | 'json' | 'latency';
export type AssertionOperator =
  | 'eq'
  | 'neq'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'contains'
  | 'not_contains'
  | 'matches'
  | 'exists'
  | 'not_exists';

export interface Assertion {
  source: AssertionSource;
  /** Header name for `header`, JSONPath (e.g. `$.data.id`) for `json`. */
  property?: string;
  operator: AssertionOperator;
  target?: string | number;
}

export interface AssertionResult {
  assertion: Assertion;
  passed: boolean;
  actual?: unknown;
  message: string;
}

export interface HttpConfig {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  followRedirects?: boolean;
  ignoreTls?: boolean;
  /** e.g. "200-299" or "200,201,301-302" */
  expectedStatus?: string;
  keyword?: string;
  keywordInvert?: boolean;
  assertions?: Assertion[];
  basicAuth?: { username: string; password: string };
  /** Redirects followed before failing (default 10; 0 = do not follow). */
  maxRedirects?: number;
  /** Encodes `body` and sets Content-Type when no header does (default: sniff JSON, else text). */
  bodyEncoding?: 'json' | 'form' | 'xml' | 'text';
  /** Client certificate (mutual TLS), PEM. */
  mtls?: { cert: string; key: string; ca?: string; passphrase?: string };
  /** http://, https:// (CONNECT) or socks5:// proxy. */
  proxy?: { url: string; username?: string; password?: string };
  /** OAuth2 client credentials: a bearer token is fetched (and cached until expiry) before each check. */
  oauth2?: { tokenUrl: string; clientId: string; clientSecret: string; scope?: string; audience?: string; authStyle?: 'body' | 'basic' };
}

export interface TcpConfig {
  host: string;
  port: number;
  tls?: boolean;
}

export const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA', 'SOA', 'PTR', 'NAPTR', 'DS', 'DNSKEY', 'TLSA', 'HTTPS', 'SVCB', 'SSHFP', 'ANY'] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];
export const DNS_TRANSPORTS = ['system', 'udp', 'tcp', 'doh'] as const;
export interface DnsConfig {
  hostname: string;
  recordType: DnsRecordType;
  /** Comma-separated resolver IPs (host or host:port). */
  resolver?: string;
  /** Comma-separated values that must all appear in the answer. */
  expected?: string;
  /** `system` uses the OS resolver library; udp/tcp/doh speak DNS directly (default system, or udp for types it cannot resolve). */
  transport?: (typeof DNS_TRANSPORTS)[number];
  /** DNS-over-HTTPS endpoint (RFC 8484), e.g. https://cloudflare-dns.com/dns-query. */
  dohUrl?: string;
  /** Resolver port for udp/tcp (default 53). */
  port?: number;
  /** Require the resolver to report the answer as DNSSEC-validated (AD bit). */
  dnssec?: boolean;
}

export interface PingConfig {
  host: string;
  count?: number;
  maxPacketLossPercent?: number;
}

export interface TlsConfig {
  host: string;
  port?: number;
  servername?: string;
  minDaysRemaining?: number;
  /** PEM certificates to trust besides the public ones, for a private CA. */
  ca?: string;
}

export interface HeartbeatConfig {
  graceSeconds?: number;
}

export type MonitorConfig = HttpConfig | TcpConfig | DnsConfig | PingConfig | TlsConfig | HeartbeatConfig | ApiConfig | BrowserConfig | MobileTestConfig;

export interface Timings {
  dns?: number;
  connect?: number;
  tls?: number;
  ttfb?: number;
  download?: number;
  total: number;
}

export interface StepResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
  error?: string;
  statusCode?: number;
  url?: string;
  assertions?: AssertionResult[];
  timings?: Timings;
}

export interface CertInfo {
  subject?: string;
  issuer?: string;
  validFrom?: string;
  validTo?: string;
  daysRemaining?: number;
  authorized?: boolean;
  authorizationError?: string;
}

export interface WebVitals {
  ttfb?: number;
  fcp?: number;
  lcp?: number;
  cls?: number;
  domContentLoaded?: number;
  load?: number;
}

export interface CheckDetails {
  timings?: Timings;
  statusCode?: number;
  headers?: Record<string, string>;
  bodySnippet?: string;
  assertions?: AssertionResult[];
  steps?: StepResult[];
  cert?: CertInfo;
  vitals?: WebVitals;
  consoleErrors?: string[];
  failedRequests?: string[];
  records?: string[];
  packetLoss?: number;
  url?: string;
  /** Telemetry monitor evaluations: group states, value and thresholds. */
  query?: QueryEvaluationDetails;
  /** Synthetic span(s) behind the traceparent sent by HTTP/API checks (recorded as APM spans). */
  trace?: SyntheticTrace;
  /** Protocol checks: what the server reported (version, banner, offsets...). */
  facts?: CheckFact[];
  /** Protocol checks: the client/server exchange, secrets masked. */
  transcript?: string[];
}

export interface CheckFact {
  label: string;
  value: string;
}

/** A synthetic client request; times are epoch microseconds. */
export interface SyntheticSpan {
  spanId: string;
  startUs: number;
  durationUs: number;
  name?: string;
  method?: string;
  url?: string;
  statusCode?: number;
  error?: string;
}

/** The root synthetic span; multi-step API tests add one child span per executed step. */
export interface SyntheticTrace extends SyntheticSpan {
  steps?: SyntheticSpan[];
}

export interface CheckOutcome {
  status: ResultStatus;
  latencyMs: number;
  message: string;
  details?: CheckDetails;
  artifact?: string;
  traceId?: string;
}

export type EscalationTargetType = 'user' | 'schedule' | 'channel';
export interface EscalationTarget {
  type: EscalationTargetType;
  id: string;
}

export interface ScheduleRestriction {
  /** ISO weekdays: 1 = Monday ... 7 = Sunday */
  daysOfWeek: number[];
  /** HH:mm in the schedule time zone */
  startTime: string;
  /** HH:mm; if <= startTime the window spans midnight */
  endTime: string;
}

export interface ScheduleLayer {
  id: string;
  name: string;
  rotationType: 'hourly' | 'daily' | 'weekly';
  shiftLength: number;
  /** ISO timestamp of the first handoff */
  startAt: string;
  /** Coverage bounds do not reset the rotation's handoff order. */
  activeFrom?: string;
  activeUntil?: string;
  participants: string[];
  restrictions?: ScheduleRestriction[];
}

export type OverrideType = 'replace' | 'add' | 'remove';

export interface StatusComponent {
  id: string;
  name: string;
  description?: string;
  monitorIds: string[];
}

export type IncidentStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';
export type IncidentImpact = 'none' | 'minor' | 'major' | 'critical';

export interface ProviderField {
  key: string;
  label: string;
  type: 'text' | 'password' | 'url' | 'number' | 'select' | 'textarea' | 'boolean';
  required?: boolean;
  placeholder?: string;
  options?: string[];
  help?: string;
}

export interface ProviderInfo {
  type: string;
  label: string;
  fields: ProviderField[];
  /** Whether users can add this as a personal contact method */
  contactMethod: boolean;
  /** Fields required when used as a personal contact method (system settings cover the rest). */
  contactFields?: ProviderField[];
  /** Picker grouping: chat, push, sms, voice, email, incident, ticketing, automation or other. */
  category?: string;
  /** One line shown in the channel picker. */
  description?: string;
  /** What the workspace must connect before this can deliver; null or absent when it is ready. */
  issue?: string | null;
}

export type StreamEvent =
  | { type: 'result'; monitorId: string; locationId: string; status: ResultStatus; latencyMs: number; at: string }
  | { type: 'monitor'; monitorId: string; status: MonitorStatus; previous: MonitorStatus; message: string; at: string }
  | { type: 'alert'; alertId: number; status: AlertStatus; summary: string; serviceId: string; at: string }
  | { type: 'incident'; incidentId: string; status: IncidentStatus; at: string }
  | { type: 'ping'; at: string };
